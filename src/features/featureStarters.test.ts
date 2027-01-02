// COVERAGE RATCHET for the model-view feature tools, not a set of hand-written cases.
//
// featureStarters.ts is every "start a modeling tool" entry point in the model
// view — Extrude, Fillet, Chamfer, Shell, Draft, Press/Pull, Loft, Revolve,
// Sweep, Texture, Text on Face, Move, Pattern, the plane pickers — and it had
// ZERO tests. It also carries, in its own comment at the top of
// cancelPlanePick, the field history of the exact fault this file exists to
// catch: a planePick flag left set meant "every tool guarded by toolBusy() —
// extrude, fillet, shell, press/pull, measure, section — returned silently and
// did nothing at all, with no message, until the app was restarted."
//
// The guard that caused that outage is still spelled `if (toolBusy()) return;`
// at 22 sites. This file asserts one property over every entry point instead of
// picking cases:
//
//     an entry point must either BEGIN something or SAY something.
//     A click that does neither is a bug, whatever the tool.
//
// It enumerates the object createFeatureStarters actually RETURNS rather than a
// list copied here, so a tool added later is covered the day it lands and
// coverage cannot decay quietly — same reason constraintCoverage.test.ts
// iterates CONSTRAINT_TOOLS and the sidecar's op coverage is a ratchet.
//
// SCOPE, stated rather than implied: the ratchet ends AT the starter. Calling
// `edgeFeature.start()` counts as beginning something; whether EdgeFeatureTool
// then puts anything on screen is that tool's own contract, tested elsewhere.
//
// WHERE THE BOUNDARY IS, and why. `createFeatureStarters` is not quite the whole
// set of model-view feature entry points: Offset Face, Thicken, edit-feature and
// the Delete key are wired directly in main.ts, and the first version of this
// file left them out — so Shell spoke when busy while the Offset Face button two
// lines away in the same ribbon group stayed a dead click. An enumerated source
// of truth that does not enumerate everything is the exact failure this file
// exists to prevent, so the second describe block below reads main.ts as TEXT
// and holds ITS toolBusy() guards to the same property, with every silent one
// named and argued for. The two blocks together cover every way a model-view
// feature can be started.
//
// KEYBOARD is not a gap, and an earlier version of this comment said it was.
// Verified path: shortcuts.ts `{ key: "e", action: "extrude" }` -> keymap.ts
// `onAction(action)` (no busy guard anywhere in keymap.ts) -> main.ts
// `handleAction(a)` -> `starters.startExtrude()` -> busy(). The "e" key and the
// ribbon button reach the same starter and both speak.
import { describe, it, expect, vi, beforeEach } from "vitest";
// `?raw` rather than fs, and TEXT rather than an import, for the reasons
// ribbonActions.test.ts gives: importing main.ts boots the whole app, and this
// tsconfig has no @types/node.
import mainSrc from "../main.ts?raw";

// The two modal helpers are mocked, not stubbed at the DOM level, for one
// reason each: `choose` resolves only when the user clicks a button, so a real
// modal would hang every async starter here forever; and this repo has no jsdom
// on purpose (see vitest.config.ts). Both mocks RECORD, because opening a
// chooser is the strongest form of "said something" a tool can do. The dynamic
// `await import("../ui/choice")` inside startCombine resolves to this mock too.
const spoke: string[] = [];
// startPrimitive's choice dialog defaults to "no shape picked" (null) for the
// generic ratchet below; the dedicated primitive-hint tests further down set
// this to "box" to drive the add-feature path.
const { chooseResolution, chooseOffered } = vi.hoisted(() => ({
  chooseResolution: { value: null as string | null },
  // the options the last choose() put on screen, as [value, label]
  chooseOffered: [] as [string, string][],
}));
vi.mock("../ui/choice", () => ({
  choose: (title: string, options: { value: string; label: string }[] = []) => {
    if (title) spoke.push(`choose(${title})`);
    chooseOffered.splice(0, chooseOffered.length, ...options.map((o): [string, string] => [o.value, o.label]));
    return Promise.resolve(chooseResolution.value);
  },
  chooseMulti: (title: string) => {
    if (title) spoke.push(`chooseMulti(${title})`);
    return Promise.resolve(null);
  },
}));
vi.mock("../ui/prompt", () => ({
  setPrompt: (t: string | null) => {
    if (t) spoke.push(`prompt(${t})`);
  },
}));
vi.mock("../ui/toast", () => ({
  toast: (m: string) => { spoke.push(`toast(${m})`); return () => {}; },
}));

// featureStarters registers its Escape handler on `window` (the plane picker and
// the face picker both do). Node has no window; this is the missing DOM, not the
// property under test.
(globalThis as unknown as { window: unknown }).window ??= {
  addEventListener() {},
  removeEventListener() {},
};

import * as THREE from "three";
import { createFeatureStarters } from "./featureStarters";
import type { PlaneDef } from "../types";

const PLANE: PlaneDef = { origin: [0, 0, 0], normal: [0, 0, 1], xdir: [1, 0, 0] };

/** Entry points this ratchet deliberately does not cover, each with its reason.
 *  Mirrors the sidecar's EXCLUDED_OPS idiom: an exclusion has to be argued for
 *  in writing, so the set cannot quietly grow to make a failure go away. */
const EXCLUDED = new Set<string>([
  // Not an entry point: it aborts an in-flight plane pick. With no pick running
  // there is nothing to abort, and doing nothing is the whole contract.
  "cancelPlanePick",
]);

/** Arguments for the starters that take them. Every enumerated name must appear
 *  here (asserted below), so a new starter with a required argument fails the
 *  day it lands instead of being silently invoked with `undefined`. */
const ARGS: Record<string, unknown[]> = {
  startFillet: [],
  startChamfer: [],
  startPressPull: [],
  startSketch: [],
  offsetPlane: [],
  createDatumPlane: [],
  createMidplane: [],
  createPlaneAtAngle: [],
  createPlaneNormal: [],
  createPlaneThreePoints: [],
  createPlaneTwoEdges: [],
  offsetPlaneFromFace: [PLANE],
  startSplit: [],
  startCombine: [],
  startSimplifyMesh: [],
  startCleanUp: [],
  startScale: [],
  startMove: [],
  startMirror: [],
  startRevolve: [],
  startLoft: [],
  startSweep: [],
  startPrimitive: [],
  startShell: [],
  startDraft: [],
  startTexture: [],
  startTextOnFace: [],
  startThread: [],
  startPattern: [],
  // The ribbon's "Rect Pattern" button already names the kind, so this skips the
  // rect/circular dialog startPattern asks. Exercised with "rect"; "circular"
  // differs only in the feature it appends.
  startBodyPattern: ["rect"],
  startExtrude: [],
  repickReference: ["f1", [0, 0, 0]],
  // a sketch's right-click entries name the sketch; f1 is the sketch in WORLDS
  copySketchToPlane: ["f1"],
  moveSketchPlane: ["f1"],
  // Insert > Canvas hands the picked plane to the canvas tool; the callback is
  // the tool's, so a no-op stands in for it (the pick itself is what answers)
  pickCanvasPlane: [() => {}],
};

interface World {
  busy: boolean;
  bodies: { id: string; name: string }[];
  features: { id: string; type: string; plane?: string; entities?: unknown[] }[];
  regions: number;
}

/** A fake FeatureStartersDeps whose every observable side effect lands in one
 *  `log`. "Acted or spoke" is then simply `log.length > 0`.
 *
 *  This is a parallel description of FeatureStartersDeps (featureStarters.ts:25)
 *  — if that interface grows a member a starter calls unconditionally, this goes
 *  stale and the test throws TypeError rather than asserting. Loud, but re-read
 *  the interface when it does. */
function harness(world: World) {
  const log: string[] = [];
  spoke.length = 0;
  const act = (what: string) => log.push(what);
  const tool = (name: string) => ({
    start: (...a: unknown[]) => act(`${name}.start(${a.length})`),
  });

  const deps = {
    store: {
      nextId: () => "new1",
      addFeature: (f: { type: string }) => act(`addFeature(${f.type})`),
      updateFeature: (id: string) => act(`updateFeature(${id})`),
      document: { features: world.features },
      buildState: { result: { bodies: world.bodies } },
      rollbackIndex: world.features.length,
      isSuppressed: (_id: string) => false,
      isBodyVisible: () => true,
      bodyName: () => null,
    },
    viewport: {
      showAllPlanes: (v: boolean) => act(`showAllPlanes(${v})`),
      set suspendPicking(v: boolean) { act(`suspendPicking(${v})`); },
      get suspendPicking() { return false; },
      pickFacePlane: () => null,
      // the face-reference pick that rides alongside pickFacePlane; null here
      // because pickFacePlane already says "no body face under the cursor"
      faceAnchor: () => null,
      hoverFaceAt: () => {},
      hoverPlane: () => {},
      clearHover: () => {},
      pickPlane: () => null,
      // null = no face pre-selected, so startExtrude takes its region branch
      selectedFacesForPressPull: () => null,
      // same for the Sketch button: no usable pre-selection, so it arms the
      // interactive plane pick (the face-first path is
      // src/features/sketchOnPreselectedFace.test.ts)
      selectedFaceSketchPlane: () => null,
      clearSelection: () => act("clearSelection"),
      selectedEdgeSelectors: () => [],
      // no body edges on screen: Sweep keeps to its sketch path (the edge
      // picker it offers otherwise is sweepPathPick.test.ts)
      visibleEdgeLines: () => [],
      selectOnlyEdge: () => {},
      getSelectedBodies: () => [] as string[],
      // no face selected either, so the whole-body tools fall to the newest
      // body (what the selection does to them is toolTargets.test.ts)
      getSelectedFaceIds: () => [] as number[],
      faceIdToBodyId: () => null,
      setSelectedBodies: () => {},
      pickFaceForPressPull: () => null,
    },
    overlay: {
      selectedRegions: () => [],
      // only `sketchId` is read on this path (selectedFacesForPressPull is null,
      // so startExtrude never reaches the plane comparison)
      regions: Array.from({ length: world.regions }, (_, i) => ({ sketchId: `s${i}` })),
    },
    sketch: { enter: () => act("sketch.enter"), setTool: () => act("sketch.setTool") },
    extrude: tool("extrude"),
    edgeFeature: tool("edgeFeature"),
    pressPull: tool("pressPull"),
    loftTool: tool("loftTool"),
    moveTool: tool("moveTool"),
    planeOffset: tool("planeOffset"),
    texture: tool("texture"),
    textOnFace: tool("textOnFace"),
    thread: tool("thread"),
    split: tool("split"),
    canvas: {
      addEventListener: (t: string) => act(`canvas.on(${t})`),
      removeEventListener: () => {},
    },
    toolBusy: () => world.busy,
    hasBody: () => world.bodies.length > 0,
    // Only a NON-EMPTY message counts as speaking. main.ts:1386 is
    // `statusEl.textContent = text`, so setStatus("") CLEARS the bar — a starter
    // that "refuses with a message" of "" tells the user exactly as much as the
    // silent `return` this whole file exists to outlaw, and the first version of
    // this harness scored it as a pass.
    setStatus: (t: string) => { if (t.trim()) act(`status(${t})`); },
    selectFeature: () => {},
    refreshInspector: () => {},
    noteCommitted: () => {},
    isSketchConsumed: () => false,
    getSelectedFeature: () => null,
    setPlanePick: (v: boolean) => act(`planePick(${v})`),
  };

  return { starters: createFeatureStarters(deps as never), log, deps };
}

/** The three world-states. One happy path would have passed on current code —
 *  it is the OTHER two that catch the silent no-ops, which is the whole point of
 *  testing shape rather than adding cases. */
const WORLDS: Record<string, World> = {
  "an empty document": { busy: false, bodies: [], features: [], regions: 0 },
  "a body and a sketch region": {
    busy: false,
    bodies: [{ id: "b1", name: "Body1" }, { id: "b2", name: "Body2" }],
    features: [{ id: "f1", type: "sketch", plane: "XY", entities: [] }],
    regions: 1,
  },
  "another tool already running": {
    busy: true,
    bodies: [{ id: "b1", name: "Body1" }],
    features: [{ id: "f1", type: "sketch", plane: "XY", entities: [] }],
    regions: 1,
  },
};

const NAMES = Object.keys(harness(WORLDS["an empty document"]!).starters)
  .filter((k) => !EXCLUDED.has(k));

describe("every feature-tool entry point acts or speaks", () => {
  for (const [worldName, world] of Object.entries(WORLDS)) {
    it.each(NAMES)(`%s answers with ${worldName}`, async (name) => {
      const { starters, log } = harness(world);
      const fn = (starters as unknown as Record<string, (...a: unknown[]) => unknown>)[name]!;
      await fn(...(ARGS[name] ?? []));
      const answered = log.length > 0 || spoke.length > 0;
      expect(
        answered,
        `${name}() with ${worldName} did nothing and said nothing — a dead button`,
      ).toBe(true);
    });
  }
});

describe("the feature entry points that live in main.ts, not in featureStarters", () => {
  // main.ts wires four model-view entry points itself — Offset Face, Thicken
  // (one function), edit-feature, and the Delete key — and they are invisible to
  // the matrix above because they never appear in the object createFeatureStarters
  // returns. Same property, read off the source: a toolBusy() EARLY RETURN either
  // says something, or it is named here with a reason.
  //
  // The cost of reading source is that this must know how the guard is spelled,
  // so it also asserts the mechanism is still there (below). Rename toolBusy and
  // this fails loudly instead of passing with a hole in it.
  const GUARD = /if \(([^)]*\btoolBusy\(\)[^)]*)\)\s*(\{[^{}]*\}|return[^;]*;)/g;
  const OWNER = /^(?:export\s+)?(?:async\s+)?function\s+(\w+)|^([\w.]+)\s*=|^(window\.addEventListener\("\w+")/;

  /** Guards that refuse and stay silent are only allowed here, with a reason.
   *  Keyed by the enclosing handler, which is what a reader greps for. */
  const SILENT_BY_DESIGN: Record<string, string> = {
    "viewport.onHit":
      "a hover/hit handler: it only sets the passive 'Del deletes this face' hint, " +
      "and a status line on every pointer move while a tool runs would flood the bar",
    "viewport.onSelectionChange":
      "same — a passive 'n edges selected' hint, fired by selection changes, not by a click on a command",
    "viewport.onBodySelectionChange":
      "same, for body selection",
    "viewport.regionHoverAt":
      "a hover PREDICATE whose false return means 'not my hit'; it starts nothing",
    "viewport.regionPickAt":
      "a pick PREDICATE: false hands the click to the next picker rather than refusing a command, " +
      "and the tool that IS running already owns the prompt",
  };

  /** The handler each guard sits in — the nearest preceding top-level binding. */
  function ownerOf(src: string, index: number): string {
    const before = src.slice(0, index).split("\n");
    for (let i = before.length - 1; i >= 0; i--) {
      const m = OWNER.exec(before[i] ?? "");
      if (m) return m[1] ?? m[2] ?? m[3] ?? "?";
    }
    return "?";
  }

  const guards = [...mainSrc.matchAll(GUARD)]
    // `!toolBusy()` is the opposite shape: it ACTS when nothing is running, so
    // there is no refusal to voice.
    .filter((m) => !(m[1] ?? "").includes("!toolBusy()"))
    .map((m) => ({
      owner: ownerOf(mainSrc, m.index ?? 0),
      speaks: (m[2] ?? "").includes("setStatus("),
    }));

  it("still finds the guard it is written to check", () => {
    // A rename or a reformat that stops this regex matching would silently
    // disable everything below, which is the standard failure of a source-reading
    // test. 8 sites at the time of writing; the floor is deliberately lower.
    expect(guards.length).toBeGreaterThanOrEqual(6);
    expect(mainSrc).toContain("function toolBusy(");
    expect(mainSrc).toContain("TOOL_BUSY_MESSAGE");
    expect(guards.every((g) => g.owner !== "?")).toBe(true);
  });

  it("has no silent toolBusy() refusal that is not argued for", () => {
    const silent = guards.filter((g) => !g.speaks).map((g) => g.owner);
    const undocumented = silent.filter((o) => !(o in SILENT_BY_DESIGN));
    expect(
      undocumented,
      `main.ts refuses silently in ${undocumented.join(", ")} — either say why ` +
        `it refused (setStatus(TOOL_BUSY_MESSAGE, "")) or add it to ` +
        `SILENT_BY_DESIGN with a reason`,
    ).toEqual([]);
  });

  it("has no stale exemption", () => {
    // An exemption naming a handler that no longer exists is a hole that reads
    // like coverage — the same reason the sidecar checks PAYLOAD_FREE.
    const owners = new Set(guards.map((g) => g.owner));
    const stale = Object.keys(SILENT_BY_DESIGN).filter((o) => !owners.has(o));
    expect(stale, `SILENT_BY_DESIGN names guards main.ts no longer has: ${stale.join(", ")}`)
      .toEqual([]);
  });

  it("makes Offset Face, Thicken, edit-feature and Delete speak", () => {
    // The three that were mute, named: a regression here is a dead click on a
    // ribbon button, and the generic assertion above would only say "undocumented".
    for (const owner of ["startFaceOffset", "editFeature"]) {
      const g = guards.filter((x) => x.owner === owner);
      expect(g.length, `no toolBusy() guard found in ${owner}`).toBeGreaterThan(0);
      expect(g.every((x) => x.speaks), `${owner} refuses silently`).toBe(true);
    }
    // The Delete key's guard sits in an anonymous keydown listener, so it is
    // identified by its owner prefix rather than a function name.
    const keydown = guards.filter((g) => g.owner.startsWith("window.addEventListener"));
    expect(keydown.length).toBeGreaterThan(0);
    expect(keydown.every((g) => g.speaks), "the Delete key refuses silently").toBe(true);
  });
});

describe("the ratchet itself", () => {
  beforeEach(() => { spoke.length = 0; });

  it("covers every entry point the app exposes, so a new one cannot slip through", () => {
    // If this fails, a starter was added and this file did not notice. It reads
    // the returned object directly, so the only way to fail is an empty export —
    // which would silently disable the whole matrix above.
    expect(NAMES.length).toBeGreaterThanOrEqual(26);
    expect(new Set(NAMES).size).toBe(NAMES.length);
  });

  it("has an argument row for every entry point", () => {
    // Without this, a starter taking a required argument would be called with
    // `undefined`, throw or bail early, and the matrix above would report on a
    // path no user can reach.
    const missing = NAMES.filter((n) => !(n in ARGS));
    expect(missing, `no ARGS entry: ${missing.join(", ")}`).toEqual([]);
    const stale = Object.keys(ARGS).filter((n) => !NAMES.includes(n));
    expect(stale, `ARGS names a starter that no longer exists: ${stale.join(", ")}`).toEqual([]);
  });
});

// Move, when what is selected is a datum plane.
//
// A datum plane is a FEATURE, never a body, so it can never appear in
// getSelectedBodies(). startMove's "none selected → active body" convenience
// therefore fired and silently began dragging an unrelated body — the last one
// in the build — while the user believed they were moving the plane they had
// just clicked.
//
// There is no other way to move an offset plane (editFeature has no datumPlane
// arm, planeOffsetTool is creation-only, moveTool takes bodies), so reaching for
// Move here is the obvious gesture. Related to field report df10c0b3: "press/pull
// to an offset plane, then move the offset plane and expect the surface to move
// with the offset plane... does not visibly do this."
describe("Move with a datum plane selected", () => {
  const world = () => ({
    busy: false,
    bodies: [{ id: "body1", name: "Body1" }, { id: "body2", name: "Body2" }],
    features: [{ id: "d1", type: "datumPlane" }],
    regions: 0,
  });

  it("refuses, instead of dragging whichever body happens to be last", () => {
    const h = harness(world());
    (h.deps as { getSelectedFeature: () => string | null }).getSelectedFeature = () => "d1";
    const starters = createFeatureStarters(h.deps as never);
    starters.startMove();
    expect(
      h.log.join("\n"),
      "Move started on a body while a datum plane was selected — the user asked to move the "
        + "plane and something else moved instead",
    ).not.toContain("moveTool.start");
  });

  it("says what to do instead, rather than refusing in silence", () => {
    const h = harness(world());
    (h.deps as { getSelectedFeature: () => string | null }).getSelectedFeature = () => "d1";
    const starters = createFeatureStarters(h.deps as never);
    starters.startMove();
    // the harness routes setStatus into `log` as `status(...)`; `spoke` is only
    // the modal/prompt sinks
    const said = [...h.log, ...spoke].join("\n");
    expect(said, "Move refused a datum plane without saying anything").toMatch(/status\(/);
    expect(said, "the message does not point at the Offset field, which is the only way").toMatch(/Offset/i);
  });

  it("still moves the active body when nothing is selected at all", () => {
    // The convenience itself is deliberate and must survive: this narrows it,
    // it does not remove it.
    const h = harness(world());
    (h.deps as { getSelectedFeature: () => string | null }).getSelectedFeature = () => null;
    const starters = createFeatureStarters(h.deps as never);
    starters.startMove();
    expect(
      h.log.join("\n"),
      "Move no longer falls back to the active body when nothing is selected",
    ).toContain("moveTool.start");
  });

  it("still moves a selected BODY, plane or no plane", () => {
    const h = harness(world());
    (h.deps.viewport as { getSelectedBodies: () => string[] }).getSelectedBodies = () => ["body1"];
    (h.deps as { getSelectedFeature: () => string | null }).getSelectedFeature = () => "d1";
    const starters = createFeatureStarters(h.deps as never);
    starters.startMove();
    expect(
      h.log.join("\n"),
      "an explicit body selection must win — the plane selection is incidental there",
    ).toContain("moveTool.start");
  });
});

// Field 637278a9: "click/select a side face, parameters panel is populated with
// the previous extrude dimensions which are editable ... I select extrude to
// extrude the side face, the previous extrude dimension is still there ... if I
// put in a start offset it adjusts my first extrude instead of the one I am
// currently working on."
//
// A face click selects the feature that made the face (main.ts viewport.onHit,
// deliberate), and nothing took it out of the inspector when a tool started, so
// the old extrude's Start offset was the only one on screen. The inspector is
// read-only while a tool runs now (inspectorPanel.test.ts); this pins the other
// half: a tool that CREATES a feature takes the last one out of the panel, AFTER
// it has started, so the single render that causes already sees the tool
// running and draws the panel locked.
describe("a create tool takes the last feature out of the inspector", () => {
  /** The reporter's state: f2, the first extrude, is the selected feature.
   *  Tool starts and selection calls land in one ordered log, and each tool
   *  keeps the done callback it was started with. */
  function reporterWorld(over: { regions?: number } = {}) {
    const h = harness({
      busy: false,
      bodies: [{ id: "b1", name: "Body1" }],
      features: [{ id: "f1", type: "sketch", plane: "XY", entities: [] }, { id: "f2", type: "extrude" }],
      regions: over.regions ?? 0,
    });
    const events: string[] = [];
    const dones: ((id: string | null) => void)[] = [];
    const deps = h.deps as unknown as Record<string, unknown>;
    for (const name of ["extrude", "edgeFeature", "pressPull", "loftTool", "moveTool", "planeOffset", "texture", "textOnFace", "thread", "split"]) {
      deps[name] = {
        start: (...a: unknown[]) => {
          events.push(`${name}.start`);
          const done = a.find((x) => typeof x === "function") as ((id: string | null) => void) | undefined;
          if (done) dones.push(done);
        },
      };
    }
    deps.selectFeature = (id: string | null) => events.push(`select(${id})`);
    deps.refreshInspector = () => events.push("refresh");
    deps.getSelectedFeature = () => "f2";
    return { deps, events, dones, starters: () => createFeatureStarters(deps as never) };
  }

  it("Extrude on a selected side face: Press/Pull starts, then f2 leaves the panel", () => {
    const w = reporterWorld();
    // a face IS selected and no sketch area lies under it, so startExtrude
    // dispatches to Press/Pull, which is what the reporter got
    (w.deps.viewport as { selectedFacesForPressPull: () => unknown }).selectedFacesForPressPull = () => ({});
    w.starters().startExtrude();
    expect(w.events).toEqual(["pressPull.start", "select(null)"]);
  });

  it("holds for every starter that opens a create tool", () => {
    // Enumerated off the returned object, like the ratchet above: a create
    // tool added later is held to this the day it lands.
    const opened: string[] = [];
    for (const name of NAMES) {
      const w = reporterWorld({ regions: 1 });
      const fn = (w.starters() as unknown as Record<string, (...a: unknown[]) => unknown>)[name]!;
      void fn(...(ARGS[name] ?? []));
      const lastStart = w.events.map((e) => e.endsWith(".start")).lastIndexOf(true);
      if (lastStart < 0) continue; // armed a pick, opened a dialog, or added a feature outright
      opened.push(name);
      expect(
        w.events.slice(lastStart + 1),
        `${name}() opened a tool and left f2 in the inspector, or cleared it BEFORE the tool ran`,
      ).toEqual(["select(null)"]);
    }
    // the floor: if the fakes stop catching the starts, the loop above passes on nothing
    expect(opened.length).toBeGreaterThanOrEqual(10);
  });

  it("a cancelled tool draws the panel again; a committed one selects what it made", () => {
    const w = reporterWorld({ regions: 1 });
    const s = w.starters();
    s.startExtrude();
    s.offsetPlaneFromFace(PLANE);
    expect(w.dones.length).toBe(2);
    for (const done of w.dones) {
      w.events.length = 0;
      done(null);
      expect(w.events, "a cancel left the panel locked: nothing redrew it").toEqual(["refresh"]);
    }
    w.events.length = 0;
    w.dones[0]!("f9");
    expect(w.events).toEqual(["select(f9)"]);
  });
});

// A starter with no tool of its own adds its feature outright. Eleven of them
// did that with a bare store.addFeature, so main.ts never heard it was the
// user's own commit: when the build failed (a Shell too thick, a Mirror that
// leaves two pieces) the message timed out and nothing was selected, where an
// Extrude's stays up with the Extrude selected.
describe("a starter that adds a feature outright commits it like a tool does", () => {
  /** Run `name`, answering every chooser with `answer` and every face pick with
   *  a click on face 3, and log the add, the note and the selection in order. */
  async function commitsOf(name: string, answer: string | null, args: unknown[] = ARGS[name] ?? []) {
    const h = harness({
      busy: false,
      bodies: [{ id: "b1", name: "Body1" }, { id: "b2", name: "Body2" }],
      features: [{ id: "s0", type: "sketch", plane: "XY", entities: [] }, { id: "s9", type: "sketch", plane: "XY", entities: [] }],
      regions: 1,
    });
    const events: string[] = [];
    const deps = h.deps as unknown as Record<string, unknown>;
    h.deps.store.addFeature = (f: { type: string }) => events.push(`add ${f.type}`);
    deps.noteCommitted = (id: string | null) => events.push(`note ${id}`);
    deps.selectFeature = (id: string | null) => events.push(`select ${id}`);
    h.deps.viewport.pickFaceForPressPull = () => ({ faceId: 3, bodyId: "b1", selector: { kind: "face" } }) as never;
    let down: ((e: unknown) => void) | null = null;
    h.deps.canvas.addEventListener = ((type: string, fn: (e: unknown) => void) => { if (type === "pointerdown") down = fn; }) as never;
    vi.stubGlobal("requestAnimationFrame", (fn: () => void) => { fn(); return 0; });
    chooseResolution.value = answer;
    try {
      const fn = (createFeatureStarters(deps as never) as unknown as Record<string, (...a: unknown[]) => unknown>)[name]!;
      await fn(...args);
      (down as ((e: unknown) => void) | null)?.({ button: 0, clientX: 0, clientY: 0, preventDefault() {}, stopImmediatePropagation() {} });
    } finally {
      chooseResolution.value = null;
      vi.unstubAllGlobals();
    }
    return events;
  }

  it.each([
    ["startMirror", "XY", "mirror"],
    ["startCombine", "join", "combine"],
    ["startRevolve", "Z", "revolve"],
    ["startSweep", "s9", "sweep"],
    ["startPrimitive", "box", "box"],
    ["startPrimitive", "cylinder", "cylinder"],
    ["startPrimitive", "sphere", "sphere"],
    ["startSimplifyMesh", null, "simplifyMesh"],
    ["startCleanUp", null, "cleanUp"],
    ["startScale", null, "scale"],
    ["startDraft", null, "draft"],
    ["startPattern", "circular", "patternCircular"],
    ["startBodyPattern", null, "patternRect"],
  ] as const)("%s (%s) adds a %s", async (name, answer, type) => {
    expect(await commitsOf(name, answer)).toEqual([`add ${type}`, "note new1", "select new1"]);
  });
});

describe("the refusal of a face pick with no body", () => {
  it("names the tool that was asked for, not Shell", () => {
    const h = harness({ busy: false, bodies: [], features: [], regions: 0 });
    h.starters.startDraft();
    expect(h.log).toEqual(["status(Draft: create or import a body first)"]);
  });
});

describe("Clean Up", () => {
  // A Clean Up saved before cones, spheres and tori were recognised has no
  // `fit`, and the sidecar keeps rebuilding it with the cylinders-only fitter
  // so a saved document does not re-face under the features that name its
  // faces. That only works if every Clean Up made FROM NOW ON says it wants the
  // new pass: without the field, a fresh Clean Up would be read as an old one.
  it("asks for the fitter that also recognises cones, spheres and tori", () => {
    const h = harness({ busy: false, bodies: [{ id: "b1", name: "Body1" }], features: [], regions: 0 });
    const added: { type: string }[] = [];
    h.deps.store.addFeature = (f: { type: string }) => added.push(f);
    createFeatureStarters(h.deps as never).startCleanUp();
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ type: "cleanUp", fit: 2 });
  });
});

// Extrude on a selected face (GH #41 a). With a visible profile parallel to the
// face, Extrude STARTS from the face, in the Extrude panel. Anything with
// nothing to start (no such profile, a curved face) pushes the face itself with
// Press/Pull, as before.
describe("Extrude on a selected face", () => {
  function faceWorld(over: { normal: [number, number, number]; flat?: boolean }) {
    const h = harness({ busy: false, bodies: [{ id: "body1", name: "Body1" }], features: [{ id: "s1", type: "sketch" }], regions: 0 });
    const deps = h.deps as unknown as Record<string, Record<string, unknown>>;
    const started: { tool: string; opts: unknown }[] = [];
    for (const name of ["extrude", "pressPull"]) {
      deps[name] = { start: (_done: unknown, opts?: unknown) => started.push({ tool: name, opts }) };
    }
    // a profile on XY, under nothing: the face is 15 above it
    const n = new THREE.Vector3(0, 0, 1);
    deps.overlay!.regions = [{ sketchId: "s1", plane: { n, plane: new THREE.Plane(n, 0) } }];
    const face = { kind: "face", by: "nearest", point: [0, 0, 15], body: "body1" };
    deps.viewport!.selectedFacesForPressPull = () => ({
      selectors: [face], faceIds: [3], normal: new THREE.Vector3(...over.normal), anchor: new THREE.Vector3(0, 0, 15), bodyId: "body1",
    });
    deps.viewport!.selectedFaceSketchPlane = () =>
      over.flat === false ? null : { plane: { origin: [0, 0, 15], normal: over.normal, xdir: [1, 0, 0] }, face };
    createFeatureStarters(deps as never).startExtrude();
    return { started, face };
  }

  it("starts the extrude FROM a flat face parallel to a profile", () => {
    const { started, face } = faceWorld({ normal: [0, 0, 1] });
    expect(started.map((s) => s.tool)).toEqual(["extrude"]);
    expect((started[0]!.opts as { fromFace: { selector: unknown; bodyId: string } }).fromFace).toMatchObject({ selector: face, bodyId: "body1" });
  });

  it("pushes the face as before when no profile is parallel to it, or it is curved", () => {
    expect(faceWorld({ normal: [1, 0, 0] }).started.map((s) => s.tool)).toEqual(["pressPull"]);
    expect(faceWorld({ normal: [0, 0, 1], flat: false }).started.map((s) => s.tool)).toEqual(["pressPull"]);
  });
});

// Field 3ff3dc1b: "I placed a primitive and could not figure out how to move
// it, only resize it." A primitive now carries its centre (x/y/z, Centre X/Y/Z
// in the inspector), and a NEW one rests on the grid: its centre is written
// half its height (a sphere's radius) above the origin, so the ground grid
// stays at z=0 and the origin marker sits at the middle of its base. Thomas's
// call (2026-10-18), reversing his 2026-10-11 "never change where primitives
// rest" for new primitives only: that rule was about saved documents, and a
// saved primitive has no x/y/z, which builds where it always did (centred).
describe("primitive placement", () => {
  it.each([
    ["box", { type: "box", length: 20, width: 20, height: 20, x: 0, y: 0, z: 10, onGrid: true }],
    ["cylinder", { type: "cylinder", radius: 10, height: 20, x: 0, y: 0, z: 10, onGrid: true }],
    ["sphere", { type: "sphere", radius: 10, x: 0, y: 0, z: 10, onGrid: true }],
  ] as const)("a new %s rests on the grid, its centre written into the feature", async (shape, want) => {
    chooseResolution.value = shape;
    const h = harness({ busy: false, bodies: [], features: [], regions: 0 });
    const added: { type: string }[] = [];
    h.deps.store.addFeature = (f: { type: string }) => added.push(f);
    await (createFeatureStarters(h.deps as never) as unknown as { startPrimitive: () => Promise<void> }).startPrimitive();
    chooseResolution.value = null;
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject(want);
  });

  it("hints that Move repositions and rotates it, after the body is placed", async () => {
    chooseResolution.value = "box";
    const h = harness({ busy: false, bodies: [], features: [], regions: 0 });
    const starters = h.starters as unknown as { startPrimitive: () => Promise<void> };
    await starters.startPrimitive();
    chooseResolution.value = null;
    expect(
      spoke.some((s) => s.startsWith("toast(")),
      "placing a primitive did not hint that Move can reposition or rotate it",
    ).toBe(true);
  });

  it("hints only once per session, not on every primitive placed", async () => {
    chooseResolution.value = "box";
    const h = harness({ busy: false, bodies: [], features: [], regions: 0 });
    const starters = h.starters as unknown as { startPrimitive: () => Promise<void> };
    await starters.startPrimitive();
    spoke.length = 0;
    chooseResolution.value = "cylinder";
    await starters.startPrimitive();
    chooseResolution.value = null;
    expect(
      spoke.filter((s) => s.startsWith("toast(")).length,
      "hinted a second time in the same session — it should have spoken once and stayed quiet",
    ).toBe(0);
  });
});

// GH #64: Mirror across a construction plane. The chooser lists the planes that
// exist where the mirror will land (before the rollback marker, not
// suppressed) after XY / XZ / YZ, named as the rest of the app names them; the
// datum's right-click entry hands its id straight in and asks nothing.
describe("Mirror across a construction plane", () => {
  function mirrorWorld() {
    const h = harness({
      busy: false,
      bodies: [{ id: "body1", name: "Body1" }],
      features: [
        { id: "f1", type: "sketch", plane: "XY", entities: [] },
        { id: "d1", type: "datumPlane" },
        { id: "d2", type: "datumPlane" }, // suppressed
        { id: "d3", type: "datumPlane" }, // after the rollback marker
      ],
      regions: 0,
    });
    h.deps.store.rollbackIndex = 3;
    h.deps.store.isSuppressed = (id: string) => id === "d2";
    const added: Record<string, unknown>[] = [];
    h.deps.store.addFeature = (f: { type: string }) => added.push(f);
    return { starters: createFeatureStarters(h.deps as never), added };
  }

  it("offers the construction planes that exist here, and picking one writes its id", async () => {
    const { starters, added } = mirrorWorld();
    chooseResolution.value = "d1";
    await starters.startMirror();
    chooseResolution.value = null;
    expect(chooseOffered).toEqual([["XY", "XY"], ["XZ", "XZ"], ["YZ", "YZ"], ["d1", "Plane1"]]);
    expect(added).toEqual([{ id: "new1", type: "mirror", plane: "d1" }]);
  });

  it("still writes a base plane as XY / XZ / YZ", async () => {
    const { starters, added } = mirrorWorld();
    chooseResolution.value = "XZ";
    await starters.startMirror();
    chooseResolution.value = null;
    expect(added).toEqual([{ id: "new1", type: "mirror", plane: "XZ" }]);
  });

  it("mirrors across a plane it is handed without asking", async () => {
    const { starters, added } = mirrorWorld();
    await starters.startMirror("d1");
    expect(spoke.filter((s) => s.startsWith("choose("))).toEqual([]);
    expect(added).toEqual([{ id: "new1", type: "mirror", plane: "d1" }]);
  });
});
