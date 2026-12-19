import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import { DocumentStore } from "../document/store";
import type { GeometryBackend } from "../geometry/client";
import { openInDefaultFolder, getDefaultFolder, inDefaultFolder, setDefaultFolder } from "./defaultFolder";

// No jsdom in this project (see vitest.config.ts): a Map-backed localStorage.
function stubStorage() {
  const m = new Map<string, string>();
  (globalThis as unknown as Record<string, unknown>).localStorage = {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
  };
}

describe("default folder preference", () => {
  beforeEach(stubStorage);
  afterEach(() => {
    delete (globalThis as unknown as Record<string, unknown>).localStorage;
  });

  it("is unset by default, so dialogs keep the system's own start folder", () => {
    expect(getDefaultFolder()).toBeNull();
    expect(inDefaultFolder("part.step")).toBe("part.step");
    expect(openInDefaultFolder()).toEqual({});
  });

  it("puts a suggested name inside the folder, with the folder's own separator", () => {
    setDefaultFolder("/srv/models/CAD");
    expect(inDefaultFolder("part.step")).toBe("/srv/models/CAD/part.step");
    expect(openInDefaultFolder()).toEqual({ defaultPath: "/srv/models/CAD" });
    setDefaultFolder("D:\\Models\\CAD\\");
    expect(inDefaultFolder("Gauge.sindri")).toBe("D:\\Models\\CAD\\Gauge.sindri");
    setDefaultFolder("/");
    expect(inDefaultFolder("a.stl")).toBe("/a.stl");
  });

  it("clears back to unset", () => {
    setDefaultFolder("/srv/models/CAD");
    setDefaultFolder(null);
    expect(getDefaultFolder()).toBeNull();
    setDefaultFolder("   ");
    expect(getDefaultFolder()).toBeNull();
  });

  it("survives having no localStorage at all", () => {
    delete (globalThis as unknown as Record<string, unknown>).localStorage;
    expect(() => setDefaultFolder("/x")).not.toThrow();
    expect(getDefaultFolder()).toBeNull();
  });
});

// The dialogs themselves: what each one is told to start in.
describe("file dialogs start in the default folder", () => {
  let calls: { kind: "open" | "save"; opts: Record<string, unknown> }[];

  beforeEach(() => {
    stubStorage();
    calls = [];
    (globalThis as unknown as Record<string, unknown>).window = {
      __TAURI_INTERNALS__: {},
      addEventListener() {},
      removeEventListener() {},
    };
    vi.doMock("@tauri-apps/plugin-dialog", () => ({
      // cancelled every time: only the options matter here
      save: async (opts: Record<string, unknown>) => (calls.push({ kind: "save", opts }), null),
      open: async (opts: Record<string, unknown>) => (calls.push({ kind: "open", opts }), null),
      message: async () => {},
    }));
  });

  afterEach(() => {
    vi.doUnmock("@tauri-apps/plugin-dialog");
    vi.resetModules();
    delete (globalThis as unknown as Record<string, unknown>).window;
    delete (globalThis as unknown as Record<string, unknown>).localStorage;
  });

  const geometry = { insertDocument: async () => ({}), onProgress: () => {} } as unknown as GeometryBackend;
  const newStore = () => new DocumentStore(geometry, { parameters: {}, features: [] });

  it("Save As of a new document suggests the default folder", async () => {
    setDefaultFolder("/srv/models/CAD");
    const { saveDocumentAs } = await import("./files");
    const store = newStore();
    await saveDocumentAs(store);
    expect(calls[0]!.kind).toBe("save");
    expect(calls[0]!.opts.defaultPath).toBe(`/srv/models/CAD/${store.fileName}.sindri`);
  });

  it("Save As of a document that has a file keeps that file's own folder", async () => {
    setDefaultFolder("/srv/models/CAD");
    const { saveDocumentAs } = await import("./files");
    const store = newStore();
    store.markSaved("/elsewhere/Gauge.sindri");
    await saveDocumentAs(store);
    expect(calls[0]!.opts.defaultPath).toBe("/elsewhere/Gauge.sindri");
  });

  it("Open, Import and Insert start in the default folder", async () => {
    setDefaultFolder("/srv/models/CAD");
    const { openDocument, importModel, insertPartFromFile } = await import("./files");
    const store = newStore();
    await openDocument(store, geometry);
    await importModel(store, geometry);
    await insertPartFromFile(store, geometry);
    expect(calls.map((c) => [c.kind, c.opts.defaultPath])).toEqual([
      ["open", "/srv/models/CAD"],
      ["open", "/srv/models/CAD"],
      ["open", "/srv/models/CAD"],
    ]);
  });

  it("with no default folder the dialogs get no start folder, as before", async () => {
    const { openDocument, saveDocumentAs } = await import("./files");
    const store = newStore();
    await openDocument(store, geometry);
    await saveDocumentAs(store);
    expect(calls[0]!.opts.defaultPath).toBeUndefined();
    expect(calls[1]!.opts.defaultPath).toBe(`${store.fileName}.sindri`);
  });
});
