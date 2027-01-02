// The once-per-document notice that a sketch's pattern copies of polygons,
// slots and text now build (patternCopiesNotice.ts). Opened the way the app
// opens a file (openDocumentAtPath, Tauri stubbed as openAtPathGuard.test.ts
// does), and read off the toast the user would see.
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  const g = globalThis as unknown as Record<string, unknown>;
  g.window = {
    __TAURI_INTERNALS__: {},
    addEventListener() {},
    removeEventListener() {},
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  };
  const ls = new Map<string, string>();
  g.localStorage = { getItem: (k: string) => ls.get(k) ?? null, setItem: (k: string, v: string) => void ls.set(k, v) };
  return { files: new Map<string, string>(), ls, toasts: [] as string[] };
});
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args: Record<string, unknown>) => {
    if (cmd === "container_is_container") return true;
    if (cmd === "container_save") { h.files.set(args["path"] as string, args["documentJson"] as string); return null; }
    if (cmd === "container_open") return h.files.get(args["path"] as string);
    return undefined;
  },
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  message: async (m: string) => { throw new Error(`unexpected dialog: ${m}`); },
}));
vi.mock("../ui/toast", () => ({ toast: (m: string) => { h.toasts.push(m); return () => {}; } }));

import { DocumentStore } from "../document/store";
import { notePatternCopies, patternCopiesSaved } from "./patternCopiesNotice";
import { openDocumentAtPath, saveToCurrentPath } from "./files";
import type { GeometryBackend } from "../geometry/client";

const backend = {
  async rebuild() { return { ok: false, error: { message: "stub" } }; },
  async init() {}, onStatus() { return () => {}; }, connected: true,
} as unknown as GeometryBackend;

const sketch = (id: string, name: string | undefined, src: Record<string, unknown>, pattern: Record<string, unknown>) => ({
  id, type: "sketch", plane: "XY", ...(name ? { name } : {}),
  entities: [src], patterns: [{ id: `${id}p`, sources: [src["id"]], ...pattern }],
});
const rect = { type: "patternRect", countX: 3, countY: 1, spacingX: 20, spacingY: 0 };
const circ = { type: "patternCircular", cx: 0, cy: 0, count: 4, angle: 360 };
const hexagon = { type: "polygon", id: "PG", x: 30, y: 0, radius: 5, sides: 6, angle: 0 };
const slot = { type: "slot", id: "S", x1: 26, y1: 0, x2: 34, y2: 0, width: 3 };
const disc = { type: "circle", id: "C", x: 30, y: 0, radius: 3 };

const AFFECTED = "/home/me/sign.sindri";
const PLAIN = "/home/me/plain.sindri";
h.files.set(AFFECTED, JSON.stringify({ version: 5, parameters: {}, features: [
  sketch("s1", undefined, disc, rect),        // a circle: built all along, not named
  sketch("s2", undefined, hexagon, rect),     // Sketch 2
  sketch("s3", "Lid vents", slot, circ),      // a named one
] }));
h.files.set(PLAIN, JSON.stringify({ version: 5, parameters: {}, features: [sketch("s1", undefined, disc, circ)] }));

async function open(path: string): Promise<string[]> {
  h.toasts.length = 0;
  const store = new DocumentStore(backend, { parameters: {}, features: [] });
  expect(await openDocumentAtPath(store, path, backend, async () => true)).toBe("ok");
  // the notice is loaded lazily after the open returns; let it land
  for (let i = 0; i < 50 && !h.toasts.length; i++) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 20));
  return [...h.toasts];
}

beforeEach(() => h.ls.clear());

describe("the pattern-copies notice", () => {
  it("names every sketch whose Rect or Circular Pattern copies a polygon or a slot, and only those", async () => {
    const said = await open(AFFECTED);
    expect(said).toEqual([
      "Sketch 2, Lid vents: the pattern copies of polygons, slots and text now build as they're drawn. " +
        "Earlier versions left them out of the model, or failed to build those sketches.",
    ]);
  });

  it("says nothing for a document whose patterns copy only what always built", async () => {
    expect(await open(PLAIN)).toEqual([]);
  });

  it("says nothing about a file drawn and saved here, where nothing changed", async () => {
    const mine = "/home/me/mine.sindri";
    const store = new DocumentStore(backend, JSON.parse(h.files.get(AFFECTED)!));
    store.markSaved(mine);
    expect(await saveToCurrentPath(store)).toBeNull();
    expect(await open(mine)).toEqual([]);
    // an older file beside it is still named
    expect(await open(AFFECTED)).toHaveLength(1);
  });

  it("says it once: opening the same file again is silent", async () => {
    expect(await open(AFFECTED)).toHaveLength(1);
    expect(await open(AFFECTED)).toEqual([]);
    expect(await open(AFFECTED)).toEqual([]);
  });

  it("still says it, and does not throw, where there is no storage at all", () => {
    const g = globalThis as unknown as Record<string, unknown>;
    const kept = g["localStorage"];
    delete g["localStorage"];
    try {
      const said: string[] = [];
      const doc = JSON.parse(h.files.get(AFFECTED)!);
      expect(notePatternCopies(doc, AFFECTED, (m) => void said.push(m))).toBe(true);
      expect(said).toHaveLength(1);
      expect(() => patternCopiesSaved(doc, AFFECTED)).not.toThrow();
    } finally {
      g["localStorage"] = kept;
    }
  });
});
