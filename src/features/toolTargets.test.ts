// A tool is made from what was selected when it was pressed.
//
// Two silent wrong-target bugs, found together:
//
//  - Revolve and Sweep read the selected sketch area only for its sketch id.
//    The feature named the sketch and nothing else, so every profile of that
//    sketch was revolved or swept and the hole of the one clicked was filled
//    (a ring swept to a solid rod), with no message.
//  - Mirror, Pattern, Scale and Simplify Mesh wrote no body at all, so the
//    sidecar could only reach the newest one: Body1 selected, Mirror pressed,
//    Body2 mirrored.
//
// What is asserted here is the FEATURE each starter writes, which is all the
// sidecar ever sees of the selection (sidecar/test_tool_targets.py builds the
// same features). With nothing selected each one writes what it always wrote.
import { describe, it, expect, vi, beforeEach } from "vitest";

// what the next choose() answers, by title; `asked` is what was put on screen
const { answers, asked, toasts } = vi.hoisted(() => ({
  answers: new Map<string, string | null>(),
  asked: [] as { title: string; options: string[] }[],
  toasts: [] as string[],
}));
vi.mock("../ui/choice", () => ({
  choose: (title: string, options: { value: string; label: string }[] = []) => {
    asked.push({ title, options: options.map((o) => o.value) });
    return Promise.resolve(answers.has(title) ? answers.get(title) : (options[0]?.value ?? null));
  },
}));
vi.mock("../ui/prompt", () => ({ setPrompt() {} }));
vi.mock("../ui/toast", () => ({ toast: (m: string) => { toasts.push(m); return () => {}; } }));
(globalThis as unknown as { window: unknown }).window ??= { addEventListener() {}, removeEventListener() {} };

import { createFeatureStarters } from "./featureStarters";
import type { Feature, Selector } from "../types";
import { t } from "../i18n";

/** A selected sketch area, with what the overlay knows of it (a WorldRegion). */
const area = (sketchId: string, at: [number, number, number], entityIds: string[], holeEntityIds?: string[][]) => ({
  sketchId, interior3D: { x: at[0], y: at[1], z: at[2] }, region: { entityIds, ...(holeEntityIds ? { holeEntityIds } : {}) },
});

interface Picked {
  regions?: ReturnType<typeof area>[];
  /** every area in sight, when nothing is selected */
  inSight?: ReturnType<typeof area>[];
  bodies?: string[];
  faces?: number[];
  edges?: Selector[];
  /** the bodies of the build, when not the usual three */
  built?: { id: string; name: string; lineage?: string[]; meshOnly?: true }[];
}

function rig(sel: Picked = {}) {
  const written: Feature[] = [];
  const status: string[] = [];
  const started: unknown[][] = [];
  const deps = {
    store: {
      nextId: () => "new1",
      addFeature: (f: Feature) => written.push(f),
      document: { features: [{ id: "s1", type: "sketch", entities: [] }, { id: "s2", type: "sketch", entities: [] }], parameters: {} },
      // `lineage`: where each body comes from, as the build says it (body2 is
      // body1's neighbour with a boss joined on by feature f7)
      buildState: { result: { bodies: sel.built ?? [
        { id: "body1", name: "Body1", lineage: ["f2/0"] },
        { id: "body2", name: "Body2", lineage: ["f4/0", "f7/0"] },
        { id: "body3", name: "Body3", lineage: ["f6/0"] },
      ] } },
      bodyName: () => undefined,
      rollbackIndex: 2,
      isSuppressed: () => false,
    },
    viewport: {
      getSelectedBodies: () => sel.bodies ?? [],
      getSelectedFaceIds: () => sel.faces ?? [],
      // faces 0-9 belong to body1, 10-19 to body2, and so on
      faceIdToBodyId: (faceId: number) => `body${Math.floor(faceId / 10) + 1}`,
      selectedEdgeSelectors: () => sel.edges ?? [],
      visibleEdgeLines: () => [],
      clearSelection() {},
    },
    overlay: { selectedRegions: () => sel.regions ?? [], regions: sel.inSight ?? sel.regions ?? [] },
    edgeFeature: { start: (...a: unknown[]) => started.push(a) },
    toolBusy: () => false,
    hasBody: () => true,
    setStatus: (text: string) => { if (text) status.push(text); },
    selectFeature() {},
    refreshInspector() {},
    noteCommitted() {},
  };
  return { starters: createFeatureStarters(deps as never), written, status, started, deps };
}

beforeEach(() => {
  answers.clear();
  asked.length = 0;
  toasts.length = 0;
});

// A rectangle `e1` with a circle `e2` inside it: the outer area has a hole.
const OUTER = area("s1", [5.5, 0, -4.5], ["e1"], [["e2"]]);
const INNER = area("s1", [10, 0, 0], ["e2"]);
const ELSEWHERE = area("s2", [0, 40, 0], ["e9"]);

describe("Revolve is made from the selected areas", () => {
  beforeEach(() => {
    answers.set(t("feature.starters.revolve.axisTitle"), "Z");
    answers.set(t("feature.starters.revolve.opTitle"), "new");
  });

  it("stores the clicked area with its hole, as an Extrude stores it", async () => {
    const h = rig({ regions: [OUTER], inSight: [OUTER, INNER] });
    await h.starters.startRevolve();
    expect(h.written).toEqual([{
      id: "new1", type: "revolve", sketch: "s1",
      regions: [[5.5, 0, -4.5]], regionEntities: [["e1"]], regionHoleEntities: [[["e2"]]],
      axis: "Z", angle: 360, operation: "new", joinTouchingOnly: true,
    }]);
  });

  it("stores every selected area of the sketch, the three lists in step", async () => {
    const h = rig({ regions: [OUTER, INNER] });
    await h.starters.startRevolve();
    expect(h.written[0]).toMatchObject({
      sketch: "s1", regions: [[5.5, 0, -4.5], [10, 0, 0]], regionEntities: [["e1"], ["e2"]], regionHoleEntities: [[["e2"]], []],
    });
    expect(toasts).toEqual([]);
  });

  it("leaves out areas selected in another sketch, and says so", async () => {
    const h = rig({ regions: [OUTER, ELSEWHERE] });
    await h.starters.startRevolve();
    expect(h.written[0]).toMatchObject({ sketch: "s1", regions: [[5.5, 0, -4.5]], regionEntities: [["e1"]] });
    expect(toasts).toEqual([t("feature.starters.profileOneSketch", { tool: t("tool.revolve") })]);
  });

  it("with nothing selected and one area in sight, writes the whole sketch as before", async () => {
    const h = rig({ regions: [], inSight: [INNER] });
    await h.starters.startRevolve();
    expect(h.written).toEqual([{ id: "new1", type: "revolve", sketch: "s1", axis: "Z", angle: 360, operation: "new", joinTouchingOnly: true }]);
  });

  it("with nothing selected and several areas in sight, still asks for one", async () => {
    const h = rig({ regions: [], inSight: [OUTER, INNER] });
    await h.starters.startRevolve();
    expect(h.written).toEqual([]);
    expect(h.status).toEqual([t("feature.starters.revolve.needsProfile")]);
  });
});

describe("Sweep is made from the selected areas", () => {
  // two concentric circles: the ring between them is the tube's section
  const RING = area("s1", [0, 2.7, 0], ["c1"], [["c2"]]);
  const TUBE = { regions: [[0, 2.7, 0]], regionEntities: [["c1"]], regionHoleEntities: [[["c2"]]] };

  it("along a path sketch", async () => {
    const h = rig({ regions: [RING] });
    await h.starters.startSweep();
    expect(h.written).toEqual([{ id: "new1", type: "sweep", profile: "s1", ...TUBE, path: "s2", operation: "new", joinTouchingOnly: true }]);
  });

  it("along edges selected beforehand", async () => {
    const edges = [{ kind: "edge", by: "nearest", point: [0, 0, 5], body: "body1" }] as Selector[];
    const h = rig({ regions: [RING], edges });
    await h.starters.startSweep();
    expect(h.written).toEqual([{ id: "new1", type: "sweep", profile: "s1", ...TUBE, pathEdges: edges, operation: "new", joinTouchingOnly: true }]);
  });

  it("with nothing selected and one area in sight, writes the whole sketch as before", async () => {
    const h = rig({ regions: [], inSight: [RING] });
    await h.starters.startSweep();
    expect(h.written).toEqual([{ id: "new1", type: "sweep", profile: "s1", path: "s2", operation: "new", joinTouchingOnly: true }]);
  });
});

/** Each whole-body tool: how to start it, and the feature type it writes. */
const BODY_TOOLS: [string, Feature["type"], (s: ReturnType<typeof rig>["starters"]) => unknown][] = [
  ["Mirror", "mirror", (s) => s.startMirror()],
  ["Rectangular Pattern", "patternRect", (s) => s.startBodyPattern("rect")],
  ["Circular Pattern", "patternCircular", (s) => s.startBodyPattern("circular")],
  ["Pattern (asked which kind)", "patternRect", (s) => s.startPattern()],
  ["Scale", "scale", (s) => s.startScale()],
  ["Simplify Mesh", "simplifyMesh", (s) => s.startSimplifyMesh()],
];

describe.each(BODY_TOOLS)("%s works on the selected body", (_name, type, start) => {
  beforeEach(() => {
    answers.set(t("feature.starters.mirror.title"), "YZ");
    answers.set(t("feature.starters.pattern.title"), "rect");
  });
  const body = (h: ReturnType<typeof rig>) => (h.written[0] as { body?: string } | undefined)?.body;
  const lineage = (h: ReturnType<typeof rig>) => (h.written[0] as { bodyLineage?: string[] } | undefined)?.bodyLineage;

  it("stamps the body selected in the Browser, not the newest", async () => {
    const h = rig({ bodies: ["body1"] });
    await start(h.starters);
    expect(h.written.map((f) => f.type)).toEqual([type]);
    expect(body(h)).toBe("body1");
  });

  // A body id is a creation counter: with the id alone, a Join boss added to
  // the part later left the tool without its body, and deleting an earlier
  // body moved it to the next body along without a word.
  it("stamps where that body comes from beside its id, every key the build gave", async () => {
    const h = rig({ faces: [12] }); // on body2, which is not the newest
    await start(h.starters);
    expect(lineage(h)).toEqual(["f4/0", "f7/0"]);
    expect(lineage(h), "a copy, not the build's own list").not.toBe(h.deps.store.buildState.result.bodies[1]!.lineage);
  });

  // The usual part is ONE body, and a face click on it before the tool is the
  // natural way in. That body is the one the tool takes with nothing selected,
  // so the feature is written exactly as it always was and keeps building
  // through everything a bodiless one does.
  it("writes no body when the selected body is the newest one anyway", async () => {
    for (const sel of [{ bodies: ["body3"] }, { faces: [25] }] as Picked[]) {
      const h = rig(sel);
      await start(h.starters);
      expect(h.written.map((f) => f.type)).toEqual([type]);
      expect("body" in h.written[0]! || "bodyLineage" in h.written[0]!, JSON.stringify(h.written[0])).toBe(false);
    }
    const one = rig({ faces: [3], built: [{ id: "body1", name: "Body1", lineage: ["f2/0"] }] });
    await start(one.starters);
    expect("body" in one.written[0]! || "bodyLineage" in one.written[0]!, JSON.stringify(one.written[0])).toBe(false);
  });

  it("counts a scan as no newest body: the solid before it is the one the tool takes", async () => {
    const built = [{ id: "body1", name: "Body1", lineage: ["f2/0"] }, { id: "body2", name: "Scan", lineage: ["f3/0"], meshOnly: true as const }];
    const solid = rig({ bodies: ["body1"], built });
    await start(solid.starters);
    expect("body" in solid.written[0]!, JSON.stringify(solid.written[0])).toBe(false);
    const scan = rig({ bodies: ["body2"], built });
    await start(scan.starters);
    expect(body(scan), "a selected scan is named, and refused by the build in words").toBe("body2");
  });

  it("takes the body that owns a selected face", async () => {
    const h = rig({ faces: [12, 14] }); // both on body2
    await start(h.starters);
    expect(body(h)).toBe("body2");
  });

  it("takes the body that owns a selected edge", async () => {
    const h = rig({ edges: [{ kind: "edge", by: "nearest", point: [0, 0, 0], body: "body1" }] as Selector[] });
    await start(h.starters);
    expect(body(h)).toBe("body1");
  });

  it("with nothing selected writes no body at all, so it builds as it always did", async () => {
    const h = rig();
    await start(h.starters);
    expect(h.written.map((f) => f.type)).toEqual([type]);
    expect("body" in h.written[0]!, JSON.stringify(h.written[0])).toBe(false);
  });

  it("with several bodies selected asks which one, and does nothing when that is cancelled", async () => {
    const which = Object.fromEntries(
      (["tool.mirror", "tool.patternRect", "tool.patternCircular", "tool.scale", "tool.simplifyMesh"] as const)
        .map((k) => [t("feature.starters.whichBody", { tool: t(k) }), k]),
    );
    const h = rig({ bodies: ["body3", "body1"] });
    for (const title of Object.keys(which)) answers.set(title, "body1");
    await start(h.starters);
    const q = asked.find((a) => a.title in which);
    expect(q?.options.sort(), "only the selected bodies are offered").toEqual(["body1", "body3"]);
    expect(body(h)).toBe("body1");
    expect(lineage(h)).toEqual(["f2/0"]);

    const none = rig({ bodies: ["body3", "body1"] });
    for (const title of Object.keys(which)) answers.set(title, null);
    await start(none.starters);
    expect(none.written).toEqual([]);
  });

  it("ignores a selected body that is not in the model as built now", async () => {
    const h = rig({ bodies: ["body9"] });
    await start(h.starters);
    expect("body" in h.written[0]!).toBe(false);
  });
});
