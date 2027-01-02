// Deleting a sketch that other features are made from asks first, and names them.
//
// It was deleted at once, with no question, and the extrude made from it turned
// red and asked for a fix to a sketch that no longer existed.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CadDocument, Feature } from "../types";
import { sketchUsers } from "../document/sketchUsers";
import mainSrc from "../main.ts?raw";

const asked: { title: string; options: { value: string }[] }[] = [];
let answer: string | null = null;
vi.mock("./choice", () => ({
  choose: async (title: string, options: { value: string }[]) => (asked.push({ title, options }), answer),
}));
const { confirmDeleteFeature } = await import("./deleteFeature");

const sketch = (id: string, more = {}) => ({ id, type: "sketch", plane: "XY", entities: [], ...more }) as unknown as Feature;
const f = (id: string, type: string, more: object) => ({ id, type, ...more }) as unknown as Feature;
const USERS: [string, Feature][] = [
  ["an extrude's profile", f("u", "extrude", { sketch: "s1" })],
  ["a revolve's profile", f("u", "revolve", { sketch: "s1" })],
  ["a loft's area", f("u", "loft", { profiles: [{ sketch: "s2" }, { sketch: "s1" }] })],
  ["an old loft's list", f("u", "loft", { sketches: ["s2", "s1"] })],
  ["a sweep's profile", f("u", "sweep", { profile: "s1", path: "s2" })],
  ["a sweep's path", f("u", "sweep", { profile: "s2", path: "s1" })],
  ["where an extrude starts", f("u", "extrude", { sketch: "s2", startFrom: { kind: "sketchPoint", sketch: "s1", entity: "p", pointIndex: 0 } })],
  ["a midplane's reference", f("u", "datumPlane", { between: [{ sketch: "s1" }, { planeId: "d" }] })],
  ["a projection's source", sketch("u", { entities: [{ type: "projected", source: { kind: "sketchCurve", sketch: "s1", entity: "e" } }] })],
];

beforeEach(() => { asked.length = 0; answer = null; });
const may = (features: Feature[], id: string) => confirmDeleteFeature({ document: { features, parameters: {} } as unknown as CadDocument } as never, id);

describe("sketchUsers", () => {
  it.each(USERS)("finds %s", (_, user) => {
    expect(sketchUsers([sketch("s1"), sketch("s2"), user], "s1")).toEqual([user]);
  });
  it("is empty for a sketch nothing uses, for its own id, and for a feature that is no sketch", () => {
    expect(sketchUsers([sketch("s1", { name: "s1" }), sketch("s2"), f("u", "extrude", { sketch: "s2" })], "s1")).toEqual([]);
    expect(sketchUsers([f("s1", "box", {}), f("u", "extrude", { sketch: "s1" })], "s1")).toEqual([]);
  });
});

describe("confirmDeleteFeature", () => {
  const used = [sketch("s0"), sketch("s1"), f("e", "extrude", { sketch: "s1" }), sketch("s3", { name: "Lid", entities: [{ source: { sketch: "s1" } }] })];

  it("names the sketch and every feature that uses it as the app lists them", async () => {
    expect(await may(used, "s1"), "closed without an answer").toBe(false);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.title).toContain("Extrude (step 3) and Lid are made from Sketch2");
    expect(asked[0]!.title).not.toMatch(/\bs1\b|\bs3\b/);
    expect(asked[0]!.options[0]!.value, "Enter must not delete").toBe("keep");
  });

  it("deletes only on the answer that says so", async () => {
    answer = "keep";
    expect(await may(used, "s1")).toBe(false);
    answer = "delete";
    expect(await may(used, "s1")).toBe(true);
  });

  it("does not ask about anything else", async () => {
    expect(await may(used, "s0")).toBe(true);
    expect(await may(used, "e")).toBe(true);
    expect(asked).toEqual([]);
  });

  it("counts the rest of a long list", async () => {
    await may([sketch("s1"), ...Array.from({ length: 9 }, (_, i) => f(`e${i}`, "extrude", { sketch: "s1" }))], "s1");
    expect(asked[0]!.title).toContain("Extrude (step 7), and 3 more");
  });
});

it("every Delete in main.ts goes through the question", () => {
  const own = mainSrc.slice(mainSrc.indexOf("async function deleteFeature("), mainSrc.indexOf("timeline.onDelete ="));
  expect(own).toContain("confirmDeleteFeature(store, id)");
  const rest = mainSrc.replace(own, "");
  // a construction plane keeps its sketches (deleteKeepingSketches): no question
  expect(rest.match(/store\.removeFeature\(/g)).toHaveLength(1);
  expect(rest).toContain("tree.onDeletePlane = (id) => store.removeFeature(id);");
});
