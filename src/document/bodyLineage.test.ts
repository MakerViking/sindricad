// The body a whole-body tool is made on, found again by where it comes from.
//
// A body id is a creation counter. These cases are the ones a stored id got
// wrong (review of r0101/w2-target): the part takes a Join boss and is a new
// body with a new id; an earlier body is deleted and every id after it names
// the next body along.
import { describe, expect, it } from "vitest";
import { bodyByLineage, bodyPick, newestBody, selectedBodyPick } from "./bodyLineage";

const A = { id: "body1", name: "A", lineage: ["x1/0"] };
const B = { id: "body2", name: "B", lineage: ["x2/0"] };
const C = { id: "body3", name: "C", lineage: ["x3/0"] };

describe("bodyPick", () => {
  it("stores the id and a copy of the lineage", () => {
    const pick = bodyPick([A, B, C], "body2");
    expect(pick).toEqual({ body: "body2", bodyLineage: ["x2/0"] });
    expect(pick.bodyLineage).not.toBe(B.lineage);
  });

  it("stores the id alone when the build gave no lineage", () => {
    expect(bodyPick([{ id: "body1" }, { id: "body2" }], "body1")).toEqual({ body: "body1" });
    expect(bodyPick([{ id: "body1", lineage: [] }], "body1")).toEqual({ body: "body1" });
  });

  it("stores the newest body too: an agent batch may make another one ahead of it", () => {
    expect(bodyPick([A, B, C], "body3")).toEqual({ body: "body3", bodyLineage: ["x3/0"] });
  });
});

describe("selectedBodyPick", () => {
  it("stores nothing for the newest body, which the tool takes anyway", () => {
    expect(selectedBodyPick([A, B, C], "body3")).toEqual({});
    expect(selectedBodyPick([A], "body1")).toEqual({});
  });

  it("stores an earlier body", () => {
    expect(selectedBodyPick([A, B, C], "body1")).toEqual({ body: "body1", bodyLineage: ["x1/0"] });
  });

  it("does not count a scan as the newest body", () => {
    const scan = { id: "body4", name: "Scan", lineage: ["x4/0"], meshOnly: true as const };
    expect(newestBody([A, B, C, scan])).toBe(C);
    expect(selectedBodyPick([A, B, C, scan], "body3")).toEqual({});
    expect(selectedBodyPick([A, B, C, scan], "body4")).toEqual({ body: "body4", bodyLineage: ["x4/0"] });
    expect(newestBody([scan])).toBeUndefined();
  });
});

describe("bodyByLineage", () => {
  const onB = { body: "body2", bodyLineage: ["x2/0"] };

  it("finds the body where it was", () => {
    expect(bodyByLineage([A, B, C], onB)).toBe(B);
  });

  it("finds it under another id once an earlier body is gone", () => {
    const b = { ...B, id: "body1" }, c = { ...C, id: "body2" };
    expect(bodyByLineage([b, c], onB)).toBe(b);
  });

  it("finds it in the body a Join made of it", () => {
    const joined = { id: "body4", name: "B", lineage: ["x2/0", "xb/0"] };
    expect(bodyByLineage([A, C, joined], onB)).toBe(joined);
  });

  it("finds the piece a tool was made on, not its sibling", () => {
    const p1 = { id: "body2", name: "B", lineage: ["x2/0", "x2/0>sp/1"] };
    const p2 = { id: "body4", name: "B (2)", lineage: ["x2/0", "x2/0>sp/2"] };
    expect(bodyByLineage([A, p1, C, p2], { body: "body4", bodyLineage: p2.lineage })).toBe(p2);
  });

  it("finds nothing when the body has become several, or is gone", () => {
    const p1 = { id: "body2", name: "B", lineage: ["x2/0", "x2/0>sp/1"] };
    const p2 = { id: "body4", name: "B (2)", lineage: ["x2/0", "x2/0>sp/2"] };
    expect(bodyByLineage([A, p1, C, p2], onB)).toBeUndefined();
    expect(bodyByLineage([A, C], onB)).toBeUndefined();
  });

  it("never falls back to the id when the lineage finds nothing", () => {
    // body2 exists, but it is C now: the id would name the wrong body
    expect(bodyByLineage([A, { ...C, id: "body2" }], onB)).toBeUndefined();
  });

  it("goes by the id for a pick that carries no lineage, and finds nothing for no pick", () => {
    expect(bodyByLineage([A, B, C], { body: "body3" })).toBe(C);
    expect(bodyByLineage([A, B, C], {})).toBeUndefined();
  });
});
