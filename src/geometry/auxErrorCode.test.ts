// A refusal's `code` and `feature_id` were dropped on the way out of these two
// calls, so an agent got prose where geom_query gave it something to branch on.
import { describe, expect, it } from "vitest";
import { Geometry } from "./client";
import { EMPTY_DOCUMENT } from "../document/store";

/** A client whose every op comes back as `error`. */
function refusing(error: Record<string, unknown>) {
  const g = new Geometry("ws://127.0.0.1:1");
  (g as unknown as { call: () => Promise<unknown> }).call = async () => ({ id: "1", ok: false, error });
  return g;
}

describe("massProperties and export keep why they failed", () => {
  const error = { message: "no", code: "badRequest", feature_id: "f3" };

  it("forwards the code and the feature", async () => {
    const g = refusing(error);
    expect(await g.massProperties(EMPTY_DOCUMENT)).toEqual({ ok: false, ...error });
    expect(await g.export(EMPTY_DOCUMENT, "stl", "/tmp/a.stl")).toEqual({ ok: false, ...error });
  });

  it("adds no keys when the sidecar sent none", async () => {
    const g = refusing({ message: "no" });
    expect(await g.massProperties(EMPTY_DOCUMENT)).toEqual({ ok: false, message: "no" });
    expect(await g.export(EMPTY_DOCUMENT, "stl", "/tmp/a.stl")).toEqual({ ok: false, message: "no" });
  });
});
