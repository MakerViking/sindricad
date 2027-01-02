// Undo and the timeline (debt audit 2026-12-11, P12). The rollback marker and
// the suppress set live in the store beside the document, and an undo used to
// swap the document alone. A step that deletes or adds a feature also moves
// the marker and drops the feature's suppression, so its undo left both where
// the step had put them: a deleted suppressed cut came back unsuppressed (and
// was built), and with the marker set, undoing an add or a delete left the
// marker one off, so a different set of features was built than before the
// step. These drive the real DocumentStore and read what it sends to build.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentStore } from "./store";
import type { CadDocument, Feature, RebuildReply } from "../types";
import type { GeometryBackend } from "../geometry/client";

const okReply = (): RebuildReply => ({
  ok: true,
  result: {
    mesh: { positions: new Float32Array(0), indices: new Uint32Array(0), faceIds: new Uint32Array(0) },
    edges: [],
    bbox: { min: [0, 0, 0], max: [1, 1, 1] },
  },
} as unknown as RebuildReply);

function promptBackend(sent: CadDocument[]): GeometryBackend {
  return {
    async rebuild(doc: CadDocument): Promise<RebuildReply> {
      sent.push(doc);
      return okReply();
    },
    async init() {},
    onStatus() { return () => {}; },
    connected: true,
  } as unknown as GeometryBackend;
}

const box = (id: string): Feature => ({ id, type: "box", length: 10, width: 10, height: 10 }) as Feature;
const sketch = (id: string): Feature => ({ id, type: "sketch", plane: "XY", entities: [] }) as Feature;
const doc = (): CadDocument => ({ parameters: {}, features: [sketch("s1"), box("b1"), box("b2"), box("b3")] });
const flush = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));

/** What the timeline says is built: the features before the marker that are
 *  not suppressed. */
const built = (s: DocumentStore) =>
  s.document.features.slice(0, s.rollbackIndex).map((f) => f.id).filter((id) => !s.isSuppressed(id));
const order = (s: DocumentStore) => s.document.features.map((f) => f.id);

let sent: CadDocument[];
let store: DocumentStore;
beforeEach(() => {
  vi.stubGlobal("window", { setTimeout, clearTimeout });
  sent = [];
  store = new DocumentStore(promptBackend(sent), doc());
});
afterEach(() => void vi.unstubAllGlobals());

const lastSent = async () => {
  await flush(5);
  return sent[sent.length - 1]!.features.map((f) => f.id);
};

describe("undo of a delete", () => {
  it("brings a suppressed feature back suppressed", async () => {
    store.toggleSuppress("b3");
    store.removeFeature("b3");
    store.undo();
    expect(order(store)).toEqual(["s1", "b1", "b2", "b3"]);
    expect(store.isSuppressed("b3")).toBe(true);
    expect(await lastSent()).toEqual(["s1", "b1", "b2"]); // the sidecar is not sent it
    expect(store.toObject().suppressed).toEqual(["b3"]);
  });

  it("puts the marker back where it was", async () => {
    store.setRollback(3); // s1 b1 b2 | b3
    store.removeFeature("b1"); // s1 b2 | b3
    expect(built(store)).toEqual(["s1", "b2"]);
    store.undo();
    expect(store.rollbackIndex).toBe(3);
    expect(built(store)).toEqual(["s1", "b1", "b2"]);
    expect(await lastSent()).toEqual(["s1", "b1", "b2"]);
  });

  it("redo takes the feature and its suppression out again", () => {
    store.toggleSuppress("b2");
    store.setRollback(3);
    store.removeFeature("b2");
    store.undo();
    store.redo();
    expect(order(store)).toEqual(["s1", "b1", "b3"]);
    expect(store.rollbackIndex).toBe(2);
    expect(store.toObject().suppressed).toBeUndefined(); // no id of a feature that is gone
  });
});

describe("undo of an add with the marker set", () => {
  it("puts the marker back, so nothing past it starts to build", async () => {
    store.setRollback(2); // s1 b1 | b2 b3
    store.addFeature(box("n1")); // s1 b1 n1 | b2 b3
    expect(built(store)).toEqual(["s1", "b1", "n1"]);
    store.undo();
    expect(store.rollbackIndex).toBe(2);
    expect(await lastSent()).toEqual(["s1", "b1"]); // b2 was rolled past before the add, and still is
    store.redo();
    expect(store.rollbackIndex).toBe(3);
    expect(await lastSent()).toEqual(["s1", "b1", "n1"]);
  });

  it("the same for a sketch copied to a plane and a sketch plane moved", () => {
    store.setRollback(2);
    store.copySketchToPlane("s1", { plane: "XZ" });
    expect(store.rollbackIndex).toBe(3);
    store.undo();
    expect(store.rollbackIndex).toBe(2);

    // the move puts a datum plane in front of the sketch, below the marker
    store.moveSketchPlane("s1", 5, { origin: [0, 0, 0], normal: [0, 0, 1], xdir: [1, 0, 0] });
    expect(store.document.features.length).toBe(5);
    expect(store.rollbackIndex).toBe(3);
    store.undo();
    expect(store.rollbackIndex).toBe(2);
    expect(built(store)).toEqual(["s1", "b1"]);
  });
});

// Moving the marker and suppressing are not undo steps (they never were), so
// an undo of an older edit must not take them back along with it.
describe("a timeline change made after a step", () => {
  it("a marker move survives the undo of the step before it", () => {
    store.addFeature(box("n1")); // s1 b1 b2 b3 n1
    store.setRollback(1); // s1 | ...
    store.undo();
    expect(order(store)).toEqual(["s1", "b1", "b2", "b3"]);
    expect(built(store)).toEqual(["s1"]);
    store.redo();
    expect(built(store)).toEqual(["s1"]);
  });

  it("rolling to the end survives it too", () => {
    store.setRollback(2);
    store.addFeature(box("n1"));
    store.setRollback(99);
    store.undo();
    expect(built(store)).toEqual(["s1", "b1", "b2", "b3"]);
    expect(store.toObject().rollback).toBeUndefined();
  });

  it("a suppress and an unsuppress survive it", () => {
    store.toggleSuppress("b1");
    store.updateFeature("b2", { length: 20 } as Partial<Feature>);
    store.toggleSuppress("b1"); // unsuppressed again
    store.toggleSuppress("b3");
    store.undo();
    expect(store.isSuppressed("b1")).toBe(false);
    expect(store.isSuppressed("b3")).toBe(true);
  });

  it("a deleted feature comes back on the side of the marker it was on", () => {
    store.setRollback(3); // s1 b1 b2 | b3
    store.removeFeature("b2"); // s1 b1 | b3, b2 was built
    store.setRollback(3); // s1 b1 b3 |
    store.setRollback(2); // s1 b1 | b3
    store.undo();
    expect(built(store)).toEqual(["s1", "b1", "b2"]);

    store.setRollback(2); // s1 b1 | b2 b3
    store.removeFeature("b2"); // s1 b1 | b3, b2 was NOT built
    store.setRollback(1);
    store.setRollback(2);
    store.undo();
    expect(built(store)).toEqual(["s1", "b1"]);
  });
});

// With no timeline change in between, an undo is the exact inverse of its
// step and a redo the exact inverse of the undo, whatever the step was and
// wherever the marker and the suppressions were.
describe("undo and redo are exact inverses on the timeline", () => {
  it("over random steps, markers and suppressions", () => {
    let seed = 12345;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const state = () => ({ order: order(store), built: built(store), file: { r: store.toObject().rollback, s: store.toObject().suppressed } });
    let n = 0;
    for (let round = 0; round < 300; round++) {
      // some timeline changes, which are not steps
      for (let k = rnd(3); k > 0; k--) {
        const feats = order(store);
        if (rnd(2)) store.setRollback(rnd(feats.length + 2));
        else if (feats.length) store.toggleSuppress(feats[rnd(feats.length)]!);
      }
      const before = state();
      const feats = order(store);
      const pick = rnd(4);
      if (pick === 0 || feats.length < 2) store.addFeature(box(`n${++n}`));
      else if (pick === 1) store.removeFeature(feats[rnd(feats.length)]!);
      else if (pick === 2) store.moveFeature(feats[rnd(feats.length)]!, rnd(feats.length));
      else store.updateFeature(feats[rnd(feats.length)]!, { name: `r${round}` } as Partial<Feature>);
      const after = state();
      store.undo();
      expect(state(), `round ${round}: undo`).toEqual(before);
      store.redo();
      expect(state(), `round ${round}: redo`).toEqual(after);
      if (rnd(3) === 0) store.undo(); // leave some rounds undone
    }
  });
});

// A feature whose build the user cancelled is taken out of the document and
// out of every snapshot taken since (withdrawFeature). The snapshots' markers
// count it, so they have to let go of it too.
describe("a cancelled add", () => {
  it("leaves the later snapshots' markers right", async () => {
    const waiting: ((r: RebuildReply) => void)[] = [];
    const held = {
      rebuild(d: CadDocument): Promise<RebuildReply> {
        sent.push(d);
        return new Promise((res) => waiting.push(res));
      },
      async init() {},
      onStatus() { return () => {}; },
      connected: true,
    } as unknown as GeometryBackend;
    store = new DocumentStore(held, doc());
    store.setRollback(2); // s1 b1 | b2 b3
    await flush();
    while (waiting.length) waiting.shift()!(okReply());
    await flush();

    const adding = store.addFeatureAndBuild(box("n1"), "Importing"); // s1 b1 n1 | b2 b3
    store.addFeature(box("n2")); // s1 b1 n1 n2 | b2 b3, while n1 builds
    expect(store.rollbackIndex).toBe(4);
    waiting.shift()!({ ok: false, error: { code: "cancelled", message: "cancelled" } } as RebuildReply);
    expect(await adding).toBe("cancelled");
    expect(order(store)).toEqual(["s1", "b1", "n2", "b2", "b3"]);
    expect(store.rollbackIndex).toBe(3);

    store.undo(); // n2's add: back to the document before it, without n1
    expect(order(store)).toEqual(["s1", "b1", "b2", "b3"]);
    expect(built(store)).toEqual(["s1", "b1"]);
  });
});

// A suppressed id that names no feature went to the next feature made: ids are
// one past the highest in the file, so an extrude whose f3 had been suppressed
// and then deleted came in suppressed, and built nothing.
describe("a file whose suppressed list names a feature it does not have", () => {
  const file = (suppressed: string[]): CadDocument => ({ parameters: {}, features: [box("f1"), box("f2")], suppressed } as CadDocument);

  it("does not suppress the next feature made, and keeps the ids that are real", async () => {
    store.load(JSON.stringify(file(["f3", "f2"])));
    expect(store.nextId()).toBe("f3");
    store.addFeature(box("f3"));
    expect(store.isSuppressed("f3")).toBe(false);
    expect(await lastSent()).toEqual(["f1", "f3"]);
    expect(store.toObject().suppressed).toEqual(["f2"]);
  });
});
