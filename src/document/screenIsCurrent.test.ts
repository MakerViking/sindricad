// store.screenIsCurrent: is the model on screen the document's own build?
//
// After a cancelled or failed build the screen keeps the previous model and
// nothing is scheduled to catch up, so "no rebuild is due" alone said yes.
// Measure then showed the edited hole's size on the unedited hole.
import { describe, expect, it } from "vitest";
import { DocumentStore } from "./store";
import type { Feature, RebuildReply, RebuildResult } from "../types";
import type { GeometryBackend } from "../geometry/client";

const RESULT: RebuildResult = {
  mesh: { positions: [0, 0, 0], indices: [0], faceIds: [0] },
  edges: [],
  bbox: { min: [0, 0, 0], max: [1, 1, 1] },
  bodies: [{ id: "body1", name: "Body1", faceStart: 0, faceCount: 1 }],
};
const OK: RebuildReply = { ok: true, result: RESULT };
const sketch = (id: string) => ({ id, type: "sketch", plane: "XY", entities: [] }) as unknown as Feature;
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };

async function built() {
  const waiting: ((r: RebuildReply) => void)[] = [];
  const be = {
    rebuild: () => new Promise<RebuildReply>((resolve) => waiting.push(resolve)),
    async init() {},
    onStatus() { return () => {}; },
    onProgress() { return () => {}; },
    async cancel() { return true; },
  } as unknown as GeometryBackend;
  const store = new DocumentStore(be, { parameters: {}, features: [] });
  const answer = async (r: RebuildReply) => { waiting.shift()!(r); await settle(); };
  store.addFeature(sketch("f1"));
  await settle();
  expect(store.screenIsCurrent).toBe(false); // still building
  await answer(OK);
  expect(store.screenIsCurrent).toBe(true);
  return { store, answer };
}

describe("screenIsCurrent", () => {
  it.each([
    ["cancelled", { ok: false, error: { code: "cancelled", message: "cancelled" } }],
    ["failed outright", { ok: false, error: { message: "geometry engine connection lost" } }],
  ] as [string, RebuildReply][])("is false after an edit whose build was %s, until one lands", async (_, reply) => {
    const { store, answer } = await built();
    store.addFeature(sketch("f2"));
    await settle();
    await answer(reply);
    expect(store.rebuildDue).toBe(false);
    expect(store.screenIsCurrent).toBe(false);
    store.undo();
    await settle();
    await answer(OK);
    expect(store.screenIsCurrent).toBe(true);
  });

  it("is false while a preview is on screen", async () => {
    const { store, answer } = await built();
    store.setPreview(sketch("p"));
    await settle();
    await answer(OK);
    expect(store.screenIsCurrent).toBe(false);
  });
});
