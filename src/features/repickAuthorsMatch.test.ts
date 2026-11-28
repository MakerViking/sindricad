// Re-pick (the timeline's "Re-pick face" on a red or amber reference) stores
// the face ITSELF, the way every tool that authors a pick does
// (authorMatch.ts): the sidecar fingerprints the clicked face against the
// timeline the repaired feature sees, and that by:"match" selector is what
// lands in the document. It used to store the click as a by:"nearest" point,
// so the repair re-bound to whatever face sat nearest that point after the
// next upstream edit, and a pick after a red step was never upgraded later.
//
// Entered where the user enters: createFeatureStarters().repickReference, the
// face-pick prompt, a pointerdown on the canvas. The oracle is the patch the
// store receives (what is stored) and how many document edits it took.
import { describe, it, expect, vi } from "vitest";

vi.mock("../ui/choice", () => ({ choose: () => Promise.resolve(null), chooseMulti: () => Promise.resolve(null) }));
vi.mock("../ui/prompt", () => ({ setPrompt: () => {} }));
vi.mock("../ui/toast", () => ({ toast: () => () => {} }));

(globalThis as unknown as { window: unknown }).window ??= {
  addEventListener() {},
  removeEventListener() {},
};
// the pick hands its result over on the next frame
(globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = (cb: () => void) => {
  cb();
  return 1;
};

import { createFeatureStarters } from "./featureStarters";
import type { Feature, Selector } from "../types";

const STALE: [number, number, number] = [-1.744, -77.567, 27];
const CLICK: [number, number, number] = [-10, -50, 53];
const FP = { centroid: [-10, -50, 53], normal: [0, 0, 1], area: 2000, type: "plane" };

type Query = (items: { kind: string; body: string; sel: Selector }[], editingId: string | null) => Promise<unknown[]> | null;

function world(query: Query | undefined) {
  const features: Feature[] = [
    { id: "f9", type: "extrude", sketch: "f8", distance: 28, operation: "new" } as unknown as Feature,
    {
      id: "f10",
      type: "press-pull",
      face: { kind: "face", by: "nearest", point: [1.3, -66.7, 25] },
      distance: 0,
      operation: "join",
      body: "body3",
      upTo: { kind: "face", by: "nearest", point: STALE },
    } as unknown as Feature,
  ];
  const updates: { id: string; patch: Partial<Feature> }[] = [];
  const asked: { items: { kind: string; body: string; sel: Selector }[]; editingId: string | null }[] = [];
  const listeners = new Map<string, (e: unknown) => void>();
  const store = {
    document: { features },
    updateFeature: (id: string, patch: Partial<Feature>) => {
      updates.push({ id, patch });
      const i = features.findIndex((f) => f.id === id);
      features[i] = { ...features[i]!, ...patch } as Feature;
    },
    ...(query
      ? {
          queryReferences: (items: { kind: string; body: string; sel: Selector }[], editingId: string | null) => {
            asked.push({ items, editingId });
            return query(items, editingId);
          },
        }
      : {}),
  };
  const viewport = {
    suspendPicking: false,
    hoverFaceAt: () => {},
    clearHover: () => {},
    pickFaceForPressPull: () => ({
      selector: { kind: "face", by: "nearest", point: CLICK } as Selector,
      bodyId: "body4",
      faceId: 7,
    }),
  };
  const canvas = {
    addEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(type, fn),
    removeEventListener: (type: string) => listeners.delete(type),
  };
  const status: string[] = [];
  const deps = {
    store,
    viewport,
    canvas,
    toolBusy: () => false,
    hasBody: () => true,
    setStatus: (s: string) => status.push(s),
    setPlanePick: () => {},
  };
  const starters = createFeatureStarters(deps as never);
  const click = () => {
    const down = listeners.get("pointerdown");
    expect(down, "Re-pick armed the face pick").toBeTruthy();
    down!({ button: 0, clientX: 10, clientY: 20, preventDefault() {}, stopImmediatePropagation() {} });
  };
  return { starters, features, updates, asked, click, status };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("Re-pick stores the face itself, not the click", () => {
  it("commits the sidecar's by:\"match\" fingerprint for the picked face, in one document edit", async () => {
    const w = world(() =>
      Promise.resolve([{ index: 0, ok: true, count: 1, entities: [{ body: "body4", sel: { kind: "face", by: "match", fp: FP } }] }]),
    );
    w.starters.repickReference("f10", STALE);
    w.click();
    await settle();
    // asked against the timeline f10 sees (everything before it), with the
    // body that owns the clicked face
    expect(w.asked).toHaveLength(1);
    expect(w.asked[0]!.editingId).toBe("f10");
    expect(w.asked[0]!.items[0]!.body).toBe("body4");
    expect(w.updates).toHaveLength(1);
    const upTo = (w.updates[0]!.patch as { upTo?: Selector }).upTo as unknown as Record<string, unknown>;
    expect(upTo.by).toBe("match");
    expect(upTo.body).toBe("body4");
    expect(upTo.fp).toEqual(FP);
    expect(upTo.point).toBeUndefined();
    // only the named selector changed
    const f10 = w.features.find((f) => f.id === "f10") as unknown as { face: Selector };
    expect((f10.face as unknown as { by: string }).by).toBe("nearest");
  });

  it("keeps the click as the fallback when the sidecar cannot author it", async () => {
    const w = world(() => Promise.resolve([{ index: 0, ok: false, count: 0, entities: [], error: "no" }]));
    w.starters.repickReference("f10", STALE);
    w.click();
    await settle();
    expect(w.updates).toHaveLength(1);
    const upTo = (w.updates[0]!.patch as { upTo?: Selector }).upTo as unknown as Record<string, unknown>;
    expect(upTo.by).toBe("nearest");
    expect(upTo.point).toEqual(CLICK);
    expect(upTo.body).toBe("body4");
  });

  it("stores the click straight away on a backend that cannot author references", async () => {
    const w = world(undefined);
    w.starters.repickReference("f10", STALE);
    w.click();
    expect(w.updates).toHaveLength(1);
    expect(((w.updates[0]!.patch as { upTo?: Selector }).upTo as unknown as { by: string }).by).toBe("nearest");
  });

  it("refuses a face on another body for a press/pull face, which only ever modifies its own body", async () => {
    // f10 pushes body3; the picked face is on body4. Stored, the sidecar would
    // look for that face on body3 and push whatever face of body3 looks most
    // like it. The up-to may be on any body (the first test), the pushed face
    // may not.
    const w = world(() =>
      Promise.resolve([{ index: 0, ok: true, count: 1, entities: [{ body: "body4", sel: { kind: "face", by: "match", fp: FP } }] }]),
    );
    const f10 = w.features.find((f) => f.id === "f10") as unknown as { face: Selector };
    const facePoint: [number, number, number] = [1.3, -66.7, 25];
    w.starters.repickReference("f10", facePoint);
    w.click();
    await settle();
    expect(w.updates).toHaveLength(0);
    expect(w.asked).toHaveLength(0);
    expect((f10.face as unknown as { by: string }).by).toBe("nearest");
    expect(w.status.some((s) => s.trim().length > 0)).toBe(true);
  });

  it("does not write over a reference that changed while the pick was being read", async () => {
    let answer!: (v: unknown[]) => void;
    const w = world(() => new Promise((r) => (answer = r)));
    w.starters.repickReference("f10", STALE);
    w.click();
    // the user undid or edited f10 in the meantime: its up-to is no longer the stale point
    const i = w.features.findIndex((f) => f.id === "f10");
    w.features[i] = { ...w.features[i]!, upTo: { kind: "face", by: "nearest", point: [0, 0, 99] } } as Feature;
    answer([{ index: 0, ok: true, count: 1, entities: [{ body: "body4", sel: { kind: "face", by: "match", fp: FP } }] }]);
    await settle();
    expect(w.updates).toHaveLength(0);
    expect(w.status.some((s) => s.trim().length > 0)).toBe(true);
  });
});
