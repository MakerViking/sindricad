// Which failure counts as the user's own commit, over the real DocumentStore and
// a backend whose builds the test releases. main.ts asks `is` while it reports a
// build's failures and calls `settled` after; e2e/own_commit_e2e.cjs drives that.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { DocumentStore } from "../document/store";
import { OwnCommit } from "./ownCommit";
import type { CadDocument, Feature, RebuildReply, RebuildResult } from "../types";
import type { GeometryBackend } from "../geometry/client";

const BUILT: RebuildReply = {
  ok: true,
  result: { mesh: { positions: [], indices: [], faceIds: [] }, edges: [], bbox: { min: [0, 0, 0], max: [1, 1, 1] }, bodies: [] } as RebuildResult,
};
const STOPPED: RebuildReply = { ok: false, error: { code: "cancelled", message: "cancelled" } };
const BOX = { id: "f1", type: "box", length: 20, width: 20, height: 20 } as Feature;
const SCALE = { id: "f2", type: "scale", factor: 1 } as Feature;
const DOC: CadDocument = { parameters: {}, features: [BOX] };

const tick = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };

async function world() {
  const waiting: ((r: RebuildReply) => void)[] = [];
  const store = new DocumentStore({
    rebuild: () => new Promise<RebuildReply>((resolve) => waiting.push(resolve)),
    async init() {},
    onStatus() { return () => {}; },
    onProgress() { return () => {}; },
    async cancel() { return true; },
  } as unknown as GeometryBackend, DOC);
  const own = new OwnCommit(store);
  /** Per settled build: was f2 the user's own commit when it was reported? */
  const reported: boolean[] = [];
  store.onBuild((s) => {
    if (s.building || !s.result) return;
    reported.push(own.is("f2"));
    own.settled();
  });
  reported.length = 0; // the subscription replays the current state
  const answer = async (r: RebuildReply) => {
    expect(waiting.length, "no build is waiting").toBeGreaterThan(0);
    waiting.shift()!(r);
    await tick();
  };
  void store.rebuildNow();
  await tick();
  return { store, own, reported, answer };
}

describe("the user's own commit", () => {
  beforeEach(() => {
    vi.stubGlobal("window", { setTimeout: (fn: () => void) => setTimeout(fn, 0), clearTimeout });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("outlasts a build that was already running, and ends with the one that has it", async () => {
    const w = await world();
    w.store.addFeature(SCALE); // the first build is still running, without it
    w.own.note("f2");
    await tick();
    await w.answer(BUILT);
    await w.answer(BUILT);
    expect(w.reported).toEqual([true, true]);
    expect(w.own.is("f2"), "a later failure of f2 is not this commit's").toBe(false);
  });

  it("outlasts a stopped build, which said nothing about it", async () => {
    const w = await world();
    await w.answer(BUILT);
    w.store.addFeature(SCALE);
    w.own.note("f2");
    await tick();
    await w.answer(STOPPED);
    expect(w.own.is("f2")).toBe(true);
  });

  it("does not pass to another document's feature of the same id", async () => {
    const w = await world();
    await w.answer(BUILT);
    w.store.addFeature(SCALE);
    w.own.note("f2");
    await tick();
    await w.answer(STOPPED);
    w.store.loadDocument({ parameters: {}, features: [BOX, { ...SCALE, factor: 3 } as Feature] });
    expect(w.own.is("f2")).toBe(false);
  });

  it("ends when the feature is undone before any build had it", async () => {
    const w = await world();
    await w.answer(BUILT);
    w.store.addFeature(SCALE);
    w.own.note("f2");
    await tick();
    await w.answer(STOPPED);
    w.store.undo();
    await tick();
    await w.answer(BUILT);
    expect(w.own.is("f2")).toBe(false);
  });
});
