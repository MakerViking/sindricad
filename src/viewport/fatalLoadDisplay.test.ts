// A load whose build crashes or comes back fatal must never leave a wrong view
// behind. Measured headless on 0.1.286, 2026-11-28:
//   D1. Open a document with bodies, then one whose first reply is fatal: the
//       viewport still drew the OLD model (hasModel, its bodies, its box, its
//       grid height) while the store's result was null and the Browser said
//       "No bodies yet". main.ts rendered only a settled result, and the
//       replacement had nulled it, so nothing ever cleared the screen.
//   D2. The load's owed Fit was parked on the fatal settle and only a reconnect
//       re-armed it. When the document then built (a rollback, a fix), its
//       bodies came up unframed, the camera still on the empty origin view.
//   D3. A stream that began and then failed left the grid at the failed
//       model's floor and the orbit containment ball on the document before,
//       and a later clearModel returned early with no model, so even File >
//       New kept both: the grid 400 mm under the origin view, and every
//       zoom-out notch dragged the orbit target toward a model that is gone.
//
// Driven through the real DocumentStore (load, newDocument, rebuildNow,
// setPreview), the real LoadDebts and the real buildDisplay.ts that main.ts
// wires, against the Viewport's own load/stream/clear methods on a stand-in
// `this` around the real camera rig (a real Viewport needs WebGL). The oracles
// are what is on screen: meshes in the scene, the grid height, the content
// ball, and where the camera stands.
import { describe, it, expect } from "vitest";
import * as THREE from "three";
import { harness } from "./rig.testkit";
import { Viewport } from "./viewport";
import { ProgressiveModel } from "./progressive";
import { disposeBody } from "./render";
import { LoadDebts } from "./loadDebts";
import { showChunk, showSettledBuild } from "./buildDisplay";
import { fitDistance } from "./cameras";
import { DocumentStore } from "../document/store";
import type { CadDocument, RebuildResult } from "../types";
import type { GeometryBackend, RebuildChunk } from "../geometry/client";

/** A Viewport with only the members the load path touches, around a real rig. */
function standIn() {
  const h = harness();
  const group = new THREE.Group();
  const vp = Object.create(Viewport.prototype) as Viewport & Record<string, unknown>;
  Object.assign(vp, {
    rig: h.rig,
    canvas: { getBoundingClientRect: () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }) },
    scene: { modelGroup: group, renderer: { localClippingEnabled: false, setSize() {} } },
    progressive: new ProgressiveModel(group, disposeBody),
    picker: { invalidate() {} },
    highlighter: null,
    model: null,
    lastResult: null,
    streaming: false,
    resolution: new THREE.Vector2(800, 600),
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
  h.rig.setOnUserMove(() => {
    vp["cameraDriven"] = true;
  });
  // The rig has no getter for its containment ball: record what it is handed.
  let ball: THREE.Box3 | null = null;
  const setContentBounds = h.rig.setContentBounds.bind(h.rig);
  h.rig.setContentBounds = (box) => {
    ball = box && !box.isEmpty() ? box.clone() : null;
    setContentBounds(box);
  };
  h.rig.update(0.016);
  return { vp, h, group, ball: () => ball };
}

/** One rebuild reply: a cube per body, `size` mm, at `centre`. */
function cubes(spec: Record<string, { centre: THREE.Vector3; size: number }>): RebuildResult {
  const positions: number[] = [];
  const faceIds: number[] = [];
  const bodies: NonNullable<RebuildResult["bodies"]> = [];
  const box = new THREE.Box3();
  for (const [id, { centre: c, size }] of Object.entries(spec)) {
    const g = new THREE.BoxGeometry(size, size, size).toNonIndexed();
    g.translate(c.x, c.y, c.z);
    g.computeBoundingBox();
    box.union(g.boundingBox!);
    const faceStart = bodies.length * 6;
    const tris = g.getAttribute("position").count / 3;
    positions.push(...(g.getAttribute("position").array as Float32Array));
    for (let t = 0; t < tris; t++) faceIds.push(faceStart + Math.floor(t / 2));
    bodies.push({ id, name: id, faceStart, faceCount: 6, etag: `${id}-1` });
  }
  return {
    mesh: { positions, indices: Array.from({ length: positions.length / 3 }, (_, i) => i), faceIds },
    edges: [],
    bbox: { min: box.min.toArray(), max: box.max.toArray() } as RebuildResult["bbox"],
    bodies,
  };
}
const BLANK: RebuildResult = {
  mesh: { positions: [], indices: [], faceIds: [] },
  edges: [],
  bbox: null as unknown as RebuildResult["bbox"],
  bodies: [],
};

// The document on screen before the Open: one 2 m cube far from the origin and
// hanging 1.6 m below it, so its framing, its grid floor and its content ball
// cannot be mistaken for the empty document's.
const OLD_CENTRE = new THREE.Vector3(3000, 0, -600);
const OLD = cubes({ old: { centre: OLD_CENTRE, size: 2000 } });
// The opened document's bodies, once it builds: a 40 mm cube off to one side.
const NEW_CENTRE = new THREE.Vector3(520, 0, 20);
const NEW = cubes({ part: { centre: NEW_CENTRE, size: 40 } });
// What the crashing build had started to stream: its floor 400 mm down.
const DOOMED = cubes({ doomed: { centre: new THREE.Vector3(0, 0, -300), size: 200 } });

const FATAL = { ok: false, error: { message: "The geometry engine stopped (worker died)" } };

type Answer = RebuildResult | typeof FATAL;
/** A backend whose every rebuild waits for the test to answer it, as a reply
 *  or a fatal error. A reply can stream (its begin, then every body), and a
 *  fatal answer can follow a stream that began: a worker that died mid-reply. */
function heldBackend() {
  const pending: ((r: unknown) => void)[] = [];
  let chunk: ((c: RebuildChunk) => void) | null = null;
  const be = {
    rebuild() {
      return new Promise((resolve) => pending.push(resolve));
    },
    async init() {},
    onRebuildChunk(fn: (c: RebuildChunk) => void) {
      chunk = fn;
      return () => {};
    },
    onStatus() { return () => {}; },
    onProgress() { return () => {}; },
    async cancel() { return true; },
  } as unknown as GeometryBackend;
  const flush = async () => {
    for (let i = 0; i < 30; i++) await Promise.resolve();
  };
  const begin = (r: RebuildResult) =>
    chunk?.({
      phase: "begin", result: r, manifest: r.bodies ?? [], bodies: [], edgesByBody: new Map(),
      triRange: { triStart: 0, triEnd: 0 }, bbox: r.bbox, done: 0, total: r.bodies?.length ?? 0,
    } as unknown as RebuildChunk);
  const bodies = (r: RebuildResult) =>
    chunk?.({
      phase: "bodies", result: r, manifest: r.bodies ?? [], bodies: r.bodies ?? [], edgesByBody: new Map(),
      triRange: { triStart: 0, triEnd: r.mesh.indices.length / 3 }, bbox: r.bbox,
      done: r.bodies?.length ?? 0, total: r.bodies?.length ?? 0,
    } as unknown as RebuildChunk);
  /** Answer the oldest rebuild still waiting. `streamed` is what reached the
   *  viewport first: a reply streams itself; a fatal answer can follow a
   *  stream of the model it was building. */
  const answer = async (a: Answer, streamed?: RebuildResult) => {
    for (let i = 0; i < 30 && !pending.length; i++) await Promise.resolve();
    const resolve = pending.shift();
    if (!resolve) throw new Error("no rebuild is waiting to be answered");
    if (streamed) {
      begin(streamed);
      bodies(streamed);
    }
    resolve("mesh" in a ? { ok: true, result: a } : a);
    await flush();
  };
  return { be, answer };
}

const docWith = (tag: string): CadDocument => ({
  parameters: {},
  features: [{ id: tag, type: "sketch", plane: "XY", entities: [] } as unknown as CadDocument["features"][number]],
});

/** The store, LoadDebts and the viewport, wired exactly as main.ts wires them. */
function app() {
  const v = standIn();
  const b = heldBackend();
  const store = new DocumentStore(b.be, { parameters: {}, features: [] });
  const owed = new LoadDebts();
  const visible = (id: string) => store.isBodyVisible(id);
  store.onReplace((how) => owed.replaced(how));
  store.onBuildChunk((c) => showChunk(v.vp, owed, c, visible));
  store.onBuildAbort(() => v.vp.abortProgressiveModel());
  store.onBuild((s) => {
    const due = owed.onBuild(s, store.hasPreview);
    showSettledBuild(v.vp, s, due, visible);
  });
  const settle = () => {
    for (let i = 0; i < 600; i++) v.h.rig.update(1 / 60);
  };
  /** What the user sees. */
  const screen = () => {
    settle();
    return {
      hasModel: v.vp["model"] != null,
      // everything drawn for the model: each body's faces and its edges
      drawn: v.group.children.length,
      gridZ: v.vp["targetGridZ"] as number,
      ball: v.ball(),
      target: v.h.rig.controls.getTarget(new THREE.Vector3()),
      distance: v.h.rig.controls.distance,
    };
  };
  return { ...v, store, owed, answer: b.answer, screen };
}

/** Launch (the blank document), then open OLD and let it draw. */
async function withOldOnScreen(stream = true) {
  const a = app();
  void a.store.rebuildNow();
  await a.answer(BLANK, stream ? BLANK : undefined);
  a.store.load(JSON.stringify(docWith("old")));
  await a.answer(OLD, stream ? OLD : undefined);
  const s = a.screen();
  // The setup: the old document is on screen, framed, its grid under it.
  expect(s.hasModel && s.drawn > 0, "the setup never drew the old document").toBe(true);
  expect(s.gridZ).toBeCloseTo(-1600, 6);
  expect(s.target.distanceTo(OLD_CENTRE), "the setup never framed the old document").toBeLessThan(1);
  return a;
}

/** The empty document's view: nothing drawn, the grid on world XY, no content
 *  ball, and the camera on Fit's human-scale origin view. */
function expectEmptyView(a: ReturnType<typeof app>, what: string) {
  const s = a.screen();
  expect(a.store.buildState.result?.bodies ?? [], "the setup: the store holds a body").toEqual([]);
  expect(s.hasModel, `${what}: the viewport still holds a model`).toBe(false);
  expect(s.drawn, `${what}: a model that is not in the document is still drawn`).toBe(0);
  expect(s.gridZ, `${what}: the grid stayed at a model's floor`).toBe(0);
  expect(s.ball, `${what}: the zoom is still contained around a model that is gone`).toBeNull();
  expect(s.target.length(), `${what}: the camera is not on the origin view`).toBeLessThan(1);
  expect(s.distance).toBeCloseTo(fitDistance(50, false), 3);
}

/** A rebuild of the same document (a rollback, a fixed feature), and the user
 *  sees its bodies framed. */
async function expectFramedWhenItBuilds(a: ReturnType<typeof app>) {
  void a.store.rebuildNow();
  await a.answer(NEW);
  const s = a.screen();
  expect(s.drawn, "the setup: the document's bodies were never drawn").toBeGreaterThan(0);
  expect(
    s.target.distanceTo(NEW_CENTRE),
    "the load's Fit was lost on the fatal reply: the bodies came up off the empty origin view",
  ).toBeLessThan(1);
  expect(s.gridZ).toBe(0);
}

describe("an Open whose first reply is fatal", () => {
  it("clears the document it replaced off the screen and frames the empty view", async () => {
    const a = await withOldOnScreen();
    a.store.load(JSON.stringify(docWith("crashes")));
    await a.answer(FATAL);
    expectEmptyView(a, "a fatal Open");
  });

  it("keeps the old document on screen while the new one is still building", async () => {
    // The other half of the rule: until the opened document's own build
    // settles, the document before it stays up and navigable (loadDebts.ts).
    const a = await withOldOnScreen();
    a.store.load(JSON.stringify(docWith("crashes")));
    for (let i = 0; i < 30; i++) await Promise.resolve();
    expect(a.screen().drawn, "the replaced document vanished before the new one settled").toBeGreaterThan(0);
    await a.answer(FATAL);
    expect(a.screen().drawn).toBe(0);
  });

  it("frames the document's bodies when it builds after all", async () => {
    const a = await withOldOnScreen();
    a.store.load(JSON.stringify(docWith("crashes")));
    await a.answer(FATAL);
    await expectFramedWhenItBuilds(a);
  });

  it("keeps the old document on screen when a second Open replaces one still building", async () => {
    // The replacement publishes "no model" just BEFORE it is announced, while
    // the first Open's build is still running: read as that build's fatal
    // settle, it wiped the document on screen before anything replaced it.
    const a = await withOldOnScreen();
    a.store.load(JSON.stringify(docWith("first")));
    for (let i = 0; i < 30; i++) await Promise.resolve(); // its build is in flight
    a.store.load(JSON.stringify(docWith("second")));
    expect(a.screen().drawn, "the second Open wiped the screen before its own first frame").toBeGreaterThan(0);
    await a.answer(FATAL); // the first one's reply, after the second Open
    await a.answer(FATAL); // the second one's own
    expectEmptyView(a, "two Opens, both fatal");
  });

  it("shows the empty document when the user stops the opened document's build", async () => {
    const a = await withOldOnScreen();
    a.store.load(JSON.stringify(docWith("slow")));
    await a.answer({ ok: false, error: { code: "cancelled", message: "cancelled" } } as unknown as typeof FATAL);
    expect(a.store.buildState.cancelled, "the setup: the build was not settled as stopped").toBe(true);
    expectEmptyView(a, "a stopped Open");
    await expectFramedWhenItBuilds(a);
  });

  it("still owes the Fit after a second fatal build", async () => {
    const a = await withOldOnScreen();
    a.store.load(JSON.stringify(docWith("crashes")));
    await a.answer(FATAL);
    void a.store.rebuildNow(); // an edit that fails as well
    await a.answer(FATAL);
    expectEmptyView(a, "a second fatal build");
    await expectFramedWhenItBuilds(a);
  });

  it("does not yank the camera to a tool preview's bodies", async () => {
    // A preview is the user mid-tool: "the first Extrude or Loft preview yanked
    // the camera" is why an unpaid Fit was ever forgiven. A preview that draws
    // settles the debt without fitting; one that fails leaves it owed.
    const a = await withOldOnScreen();
    a.store.load(JSON.stringify(docWith("crashes")));
    await a.answer(FATAL);
    a.store.setPreview({ id: "p1", type: "extrude" } as unknown as Parameters<DocumentStore["setPreview"]>[0]);
    await a.answer(NEW);
    const s = a.screen();
    expect(s.drawn, "the setup: the preview never drew").toBeGreaterThan(0);
    expect(s.target.length(), "a tool preview re-fit the camera mid-tool").toBeLessThan(1);
    a.store.setPreview(null);
    await a.answer(NEW);
    expect(a.screen().target.length(), "the commit after the tool re-fit the camera").toBeLessThan(1);
  });
});

describe("in Ortho", () => {
  it("the empty view's camera stands where Fit puts it, not where the old model's ball says", async () => {
    // fitDistance reads the content ball for how far an ortho camera stands
    // back, and clearModel fitted before dropping it: 1,992 mm out for a 50 mm
    // view (measured in the app, a 2 m box then a fatal Open).
    const a = app();
    a.h.rig.setProjectionMode("ortho");
    void a.store.rebuildNow();
    await a.answer(BLANK, BLANK);
    a.store.load(JSON.stringify(docWith("old")));
    await a.answer(OLD, OLD);
    a.store.load(JSON.stringify(docWith("crashes")));
    await a.answer(FATAL);
    const s = a.screen();
    expect(a.h.rig.isOrtho(), "the setup: not in Ortho").toBe(true);
    expect(s.drawn).toBe(0);
    expect(s.target.length()).toBeLessThan(1);
    expect(s.distance, "the camera stood back by the gone model's reach").toBeCloseTo(fitDistance(50, true), 3);
  });
});

describe("an Open whose stream began and then failed", () => {
  it("leaves nothing of either model, the grid on world XY and no content ball", async () => {
    const a = await withOldOnScreen();
    a.store.load(JSON.stringify(docWith("crashes")));
    await a.answer(FATAL, DOOMED);
    expectEmptyView(a, "a partial stream, then a fatal reply");
  });

  it("frames the document's bodies when it builds after all", async () => {
    // The stream's first frame paid the Fit on a model that never arrived.
    const a = await withOldOnScreen();
    a.store.load(JSON.stringify(docWith("crashes")));
    await a.answer(FATAL, DOOMED);
    await expectFramedWhenItBuilds(a);
  });

  // Thomas, after a crashed load and File > New: "the grid was way further
  // away than normal, and scrolling in or out doesn't move it much". The blank
  // document's reply streams (a bodyless frame), arrives whole, or, with the
  // engine still restarting after the crash, fails as well.
  const NEW_REPLIES: [string, () => Parameters<ReturnType<typeof app>["answer"]>][] = [
    ["streamed", () => [BLANK, BLANK]],
    ["not streamed", () => [BLANK]],
    ["fatal too", () => [FATAL]],
  ];
  for (const [label, reply] of NEW_REPLIES) {
    it(`is fully undone by File > New (its reply ${label}): grid, content ball, and the zoom`, async () => {
      const a = await withOldOnScreen();
      a.store.load(JSON.stringify(docWith("crashes")));
      await a.answer(FATAL, DOOMED);
      a.store.newDocument();
      await a.answer(...reply());
      expectEmptyView(a, `File > New after a crashed stream, its reply ${label}`);
      // Zoom out about the origin with the wheel: a similarity about the
      // target, so the target must not move. Contained around the old model's
      // ball, the first notch dragged it hundreds of mm toward a document that
      // is gone.
      for (let i = 0; i < 4; i++) a.h.rig.zoomBy(1.25, new THREE.Vector3(0, 0, 0));
      const s = a.screen();
      expect(s.target.length(), "zooming out over the empty view walked the orbit target away").toBeLessThan(1e-6);
      expect(s.distance).toBeCloseTo(fitDistance(50, false) * 1.25 ** 4, 3);
    });
  }

  it("is undone the same way by a stream that aborts before a fatal reply on a NON-streamed Open", async () => {
    // Same as above, with the old document drawn by a reply that never
    // streamed (setModel only): the abort path must not depend on how the
    // model it replaces was drawn.
    const a = await withOldOnScreen(false);
    a.store.load(JSON.stringify(docWith("crashes")));
    await a.answer(FATAL, DOOMED);
    expectEmptyView(a, "a partial stream over a committed model, then a fatal reply");
  });
});
