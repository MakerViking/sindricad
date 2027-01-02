// An import is a replaceable result (strategy 2026-11-22 item 5). The import
// feature used to hold a path and a geometry blob, nothing else: nobody could
// tell which bytes or which importer made the body, a document could not be
// re-imported on a machine without the file, and the only way to get a better
// importer's result was to import again and rebuild every later feature by hand.
//
// These follow the four pieces from the socket to the document:
// - provenance on the feature (sourceHash, importerVersion, sourceEmbedded) and
//   the embedded source carried by a save;
// - the client opts into the sidecar's result cache;
// - mesh first, then swap: a `preview` frame reaches the store, and the
//   preview is gone once the import lands, is stopped or fails;
// - "Update import from source": reimport, compare, ask, apply as ONE undo
//   step that restores the old blob exactly; a document whose imports predate
//   the current importer is OFFERED the update, never re-run silently.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Geometry, type GeometryBackend, type ImportPreview } from "../geometry/client";
import { DocumentStore } from "../document/store";
import type { CadDocument, Feature, ImportCompareRow, RebuildReply, RebuildResult } from "../types";
import { t } from "../i18n";
import { IMPORTER_VERSION } from "./importerVersion";

class FakeSocket {
  static made: FakeSocket[] = [];
  static readonly OPEN = 1;
  readyState = 0;
  binaryType = "";
  sent: Record<string, unknown>[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeSocket.made.push(this);
  }
  send(raw: string) {
    this.sent.push(JSON.parse(raw));
  }
  close() {}
  frame(o: object) {
    this.onmessage!({ data: JSON.stringify(o) });
  }
}

function connected(): { g: Geometry; sock: FakeSocket } {
  const g = new Geometry("ws://127.0.0.1:8765");
  (g as unknown as { connect(): void }).connect();
  const sock = FakeSocket.made.at(-1)!;
  sock.readyState = FakeSocket.OPEN;
  sock.onopen?.();
  return { g, sock };
}

const b64 = (a: Float32Array | Uint32Array) => {
  const u8 = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  let s = "";
  for (const c of u8) s += String.fromCharCode(c);
  return btoa(s);
};

describe("the client: cache, preview and provenance on the wire", () => {
  beforeEach(() => {
    FakeSocket.made = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("window", { setTimeout, clearTimeout });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("asks for the cache and, with a preview listener, for the preview", async () => {
    const { g, sock } = connected();
    const seen: ImportPreview[] = [];
    const p = g.importGeometry("/tmp/case.stl", "stl", undefined, (pv) => seen.push(pv));
    const req = sock.sent.at(-1)!;
    expect(req).toMatchObject({ op: "import", path: "/tmp/case.stl", format: "stl", cache: true, preview: true });
    const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const idx = new Uint32Array([0, 1, 2]);
    // a preview for another request is not ours
    sock.frame({ id: "other", status: "preview", positions: b64(pos), indices: b64(idx), triangles: 1, vertices: 3 });
    expect(seen).toEqual([]);
    sock.frame({ id: req.id, status: "preview", positions: b64(pos), indices: b64(idx), triangles: 1, vertices: 3 });
    expect(seen).toHaveLength(1);
    expect([...seen[0]!.positions]).toEqual([...pos]);
    expect([...seen[0]!.indices]).toEqual([...idx]);
    sock.frame({ id: req.id, ok: true, result: {
      geom: "g1", name: "case", solid: true, faces: 900, sourceHash: "a".repeat(64), importerVersion: 1,
      sourceEmbedded: true, cached: true,
    } });
    const r = await p;
    expect(r.ok && r.sourceHash).toBe("a".repeat(64));
    expect(r.ok && r.importerVersion).toBe(1);
    expect(r.ok && r.sourceEmbedded).toBe(true);
    expect(r.ok && r.cached).toBe(true);
    // a preview frame after the reply is ignored, not thrown on
    sock.frame({ id: req.id, status: "preview", positions: b64(pos), indices: b64(idx), triangles: 1, vertices: 3 });
    expect(seen).toHaveLength(1);
  });

  it("does not ask for a preview nobody will draw, and keeps sourceNotEmbedded", async () => {
    const { g, sock } = connected();
    const p = g.importGeometry("/tmp/big.stl", "stl");
    const req = sock.sent.at(-1)!;
    expect(req.cache).toBe(true);
    expect("preview" in req).toBe(false);
    sock.frame({ id: req.id, ok: true, result: {
      geom: "g", name: "big", solid: true, faces: 6, sourceHash: "b".repeat(64), importerVersion: 1,
      sourceNotEmbedded: { bytes: 60_000_000, limit: 50_331_648 },
    } });
    const r = await p;
    expect(r.ok && r.sourceNotEmbedded).toEqual({ bytes: 60_000_000, limit: 50_331_648 });
    expect(r.ok && "sourceEmbedded" in r).toBe(false);
  });

  it("reimports by hash and path, and maps `missing`", async () => {
    const { g, sock } = connected();
    const p = g.reimportGeometry({ path: "/x/case.stl", format: "stl", sourceHash: "c".repeat(64), name: "case" });
    const req = sock.sent.at(-1)!;
    expect(req).toMatchObject({ op: "reimport", path: "/x/case.stl", format: "stl", sourceHash: "c".repeat(64), name: "case" });
    sock.frame({ id: req.id, ok: true, result: { missing: true } });
    expect(await p).toEqual({ ok: true, missing: true });
    const q = g.reimportGeometry({ format: "stl", sourceHash: "c".repeat(64) });
    const req2 = sock.sent.at(-1)!;
    expect("path" in req2).toBe(false);
    sock.frame({ id: req2.id, ok: true, result: { geom: "g2", name: "case", solid: true, faces: 450, from: "embedded",
      sourceHash: "c".repeat(64), importerVersion: 2, sourceEmbedded: true } });
    const r = await q;
    expect(r.ok && !("missing" in r) && r.from).toBe("embedded");
  });
});

// --- the document side ---------------------------------------------------------

const okReply = (): RebuildReply => ({
  ok: true,
  result: {
    mesh: { positions: new Float32Array(0), indices: new Uint32Array(0), faceIds: new Uint32Array(0) },
    edges: [], bbox: { min: [0, 0, 0], max: [1, 1, 1] },
  } as unknown as RebuildResult,
});

describe("File > Import: provenance on the feature, preview, then swap", () => {
  const path = "/tmp/case.stl";
  let reported: string[];

  beforeEach(() => {
    reported = [];
    (globalThis as unknown as Record<string, unknown>).window = {
      __TAURI_INTERNALS__: {},
      addEventListener() {},
      removeEventListener() {},
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    };
    vi.doMock("@tauri-apps/plugin-dialog", () => ({
      open: async () => path,
      message: async (m: string) => void reported.push(m),
    }));
  });
  afterEach(() => {
    vi.doUnmock("@tauri-apps/plugin-dialog");
    vi.resetModules();
    delete (globalThis as unknown as Record<string, unknown>).window;
  });

  function backendWith(reply: object, opts: { previewFirst?: boolean } = {}) {
    const previews: (ImportPreview | null)[] = [];
    const backend = {
      async init() {}, onStatus() { return () => {}; }, connected: true,
      async importGeometry(_p: string, _f: string, onStarted?: (id: string) => void,
                           onPreview?: (p: ImportPreview) => void) {
        onStarted?.("imp-1");
        if (opts.previewFirst && onPreview) {
          onPreview({ positions: new Float32Array(9), indices: new Uint32Array([0, 1, 2]), triangles: 1 });
        }
        return { ok: true, name: "case", geom: "blob:new", solid: true, faces: 900, ...reply };
      },
      async rebuild() { return okReply(); },
    } as unknown as GeometryBackend;
    return { backend, previews };
  }

  it("records the source hash, the importer and the embedded copy on the feature", async () => {
    const { backend } = backendWith({ sourceHash: "d".repeat(64), importerVersion: 1, sourceEmbedded: true });
    const store = new DocumentStore(backend, { parameters: {}, features: [] });
    const { importModel } = await import("./files");
    await importModel(store, backend);
    const f = store.document.features[0] as Extract<Feature, { type: "import" }>;
    expect(f).toMatchObject({ type: "import", geom: "blob:new", source: path, sourceHash: "d".repeat(64),
                              importerVersion: 1, sourceEmbedded: true });
  });

  it("an import from a sidecar without provenance makes exactly the feature it always did", async () => {
    const { backend } = backendWith({});
    const store = new DocumentStore(backend, { parameters: {}, features: [] });
    const { importModel } = await import("./files");
    await importModel(store, backend);
    const f = store.document.features[0]!;
    expect("sourceHash" in f || "importerVersion" in f || "sourceEmbedded" in f).toBe(false);
  });

  it("shows the preview while the import runs and takes it down once the body is built", async () => {
    const { backend } = backendWith({ sourceHash: "e".repeat(64), importerVersion: 1 }, { previewFirst: true });
    const store = new DocumentStore(backend, { parameters: {}, features: [] });
    const seen: (ImportPreview | null)[] = [];
    store.onImportPreview((p) => seen.push(p));
    const { importModel } = await import("./files");
    await importModel(store, backend);
    expect(seen.length).toBe(2);
    expect(seen[0]?.triangles).toBe(1);
    expect(seen[1]).toBeNull();
    expect(store.importPreview).toBeNull();
    expect(store.document.features).toHaveLength(1);
  });

  it("a failed import takes the preview down too", async () => {
    const backend = {
      async init() {}, onStatus() { return () => {}; }, connected: true,
      async importGeometry(_p: string, _f: string, _s?: unknown, onPreview?: (p: ImportPreview) => void) {
        onPreview?.({ positions: new Float32Array(9), indices: new Uint32Array([0, 1, 2]), triangles: 1 });
        return { ok: false, message: "no" };
      },
      async rebuild() { return okReply(); },
    } as unknown as GeometryBackend;
    const store = new DocumentStore(backend, { parameters: {}, features: [] });
    const { importModel } = await import("./files");
    await importModel(store, backend);
    expect(store.importPreview).toBeNull();
    expect(store.document.features).toEqual([]);
  });

  it("a save carries the embedded sources the document names, once each", async () => {
    const { referencedSources } = await import("./files");
    const doc: CadDocument = { parameters: {}, features: [
      { id: "a", type: "import", format: "stl", name: "a", geom: "g1", sourceHash: "1".repeat(64), sourceEmbedded: true },
      { id: "b", type: "import", format: "stl", name: "b", geom: "g2", sourceHash: "1".repeat(64), sourceEmbedded: true },
      { id: "c", type: "import", format: "3mf", name: "c", geom: "g3", sourceHash: "2".repeat(64) },
      { id: "d", type: "import", format: "step", name: "d", geom: "g4", sourceHash: "3".repeat(64), sourceEmbedded: true },
      { id: "e", type: "import", format: "stl", name: "e", geom: "g5" },
    ] as Feature[] };
    const store = new DocumentStore(backendWith({}).backend, doc);
    expect(referencedSources(store)).toEqual([{ hash: "1".repeat(64), format: "stl" }]);
  });
});

// --- Update import from source ---------------------------------------------------

describe("Update import from source", () => {
  beforeEach(() => vi.stubGlobal("window", { setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {} }));
  afterEach(() => vi.unstubAllGlobals());
  const OLD = "blob:old";
  const NEW = "blob:new";
  const doc = (): CadDocument => ({ parameters: {}, features: [
    { id: "imp", type: "import", format: "stl", name: "case", geom: OLD, source: "/gone/case.stl", solid: true,
      keepCavities: true, meshOnly: true, sourceHash: "f".repeat(64), sourceEmbedded: true } as Feature,
    { id: "ch", type: "chamfer", distance: 1, edges: { kind: "edge", by: "nearest", point: [1, 1, 1] } } as Feature,
  ] });
  const rows: ImportCompareRow[] = [
    { id: "imp", type: "import", verdict: "changed",
      before: { bodies: 1, faces: 1342, volume: 100, owned: 0, error: null, shaky: 0 },
      after: { bodies: 1, faces: 900, volume: 100.1, owned: 0, error: null, shaky: 0 } },
    { id: "ch", type: "chamfer", verdict: "same",
      before: { bodies: 1, faces: 10, volume: 99, owned: 2, error: null, shaky: 0 },
      after: { bodies: 1, faces: 10, volume: 99, owned: 2, error: null, shaky: 0 } },
  ];

  function backend(reimport: object) {
    const calls: { op: string; args: unknown[] }[] = [];
    const be = {
      async init() {}, onStatus() { return () => {}; }, connected: true,
      async rebuild() { return okReply(); },
      async reimportGeometry(...args: unknown[]) { calls.push({ op: "reimport", args }); return reimport; },
      async compareImport(...args: unknown[]) {
        calls.push({ op: "compare", args });
        return { ok: true, rows, summary: { same: 1, changed: 1, broken: 0, fixed: 0 } };
      },
    } as unknown as GeometryBackend;
    return { be, calls };
  }

  const fresh = { ok: true, geom: NEW, name: "case", solid: true, faces: 900, keepCavities: true,
                  sourceHash: "f".repeat(64), importerVersion: IMPORTER_VERSION, sourceEmbedded: true, from: "embedded" };

  it("compares, asks, and applies as one undo step that restores the old blob exactly", async () => {
    const { be, calls } = backend(fresh);
    const store = new DocumentStore(be, doc());
    const { updateImportFromSource } = await import("./importUpdate");
    let asked: ImportCompareRow[] = [];
    const out = await updateImportFromSource(store, be, "imp", {
      confirm: async (r) => { asked = r; return true; },
      report: async () => {},
      note: () => {},
    });
    expect(out).toBe("applied");
    expect(calls.map((c) => c.op)).toEqual(["reimport", "compare"]);
    expect(calls[0]!.args[0]).toMatchObject({ path: "/gone/case.stl", format: "stl", sourceHash: "f".repeat(64), name: "case" });
    // the comparison builds the import with exactly the fields the update writes,
    // and a field the new result no longer has is sent as null (removed)
    const [, fid, patch] = calls[1]!.args as [CadDocument, string, Record<string, unknown>];
    expect(fid).toBe("imp");
    expect(patch).toMatchObject({ geom: NEW, meshOnly: null, importerVersion: IMPORTER_VERSION });
    expect(asked).toEqual(rows);
    const f = store.document.features[0] as Record<string, unknown>;
    expect(f).toMatchObject({ geom: NEW, importerVersion: IMPORTER_VERSION, name: "case", source: "/gone/case.stl" });
    expect("meshOnly" in f).toBe(false);
    store.undo();
    expect(store.document.features[0]).toEqual(doc().features[0]);
  });

  it("keeps the current import when the user says no", async () => {
    const { be } = backend(fresh);
    const store = new DocumentStore(be, doc());
    const { updateImportFromSource } = await import("./importUpdate");
    const out = await updateImportFromSource(store, be, "imp", { confirm: async () => false, report: async () => {}, note: () => {} });
    expect(out).toBe("kept");
    expect(store.document.features).toEqual(doc().features);
    expect(store.canUndo).toBe(false);
  });

  it("says where it looked when there is no copy and no file", async () => {
    const { be, calls } = backend({ ok: true, missing: true });
    const store = new DocumentStore(be, doc());
    const { updateImportFromSource } = await import("./importUpdate");
    const said: string[] = [];
    const out = await updateImportFromSource(store, be, "imp", {
      confirm: async () => true, report: async (m) => void said.push(m), note: () => {} });
    expect(out).toBe("missing");
    expect(calls.map((c) => c.op)).toEqual(["reimport"]);
    expect(said).toEqual([t("file.importUpdate.missing", { name: "case", path: "/gone/case.stl" })]);
  });

  it("an update that changes nothing records the importer without asking", async () => {
    const { be, calls } = backend({ ...fresh, geom: OLD, meshOnly: true });
    const store = new DocumentStore(be, doc());
    const { updateImportFromSource } = await import("./importUpdate");
    const notes: string[] = [];
    const out = await updateImportFromSource(store, be, "imp", {
      confirm: async () => { throw new Error("asked"); }, report: async () => {}, note: (m) => notes.push(m) });
    expect(out).toBe("current");
    expect(calls.map((c) => c.op)).toEqual(["reimport"]);
    expect(store.document.features[0]).toMatchObject({ geom: OLD, importerVersion: IMPORTER_VERSION });
    expect(notes).toEqual([t("file.importUpdate.current", { name: "case" })]);
  });

  it("finds the imports that predate the current importer, and only the ones it can update", async () => {
    const { outdatedImports } = await import("./importUpdate");
    const d: CadDocument = { parameters: {}, features: [
      { id: "a", type: "import", format: "stl", name: "a", geom: "g", source: "/a.stl" },
      { id: "b", type: "import", format: "stl", name: "b", geom: "g", importerVersion: IMPORTER_VERSION, sourceHash: "1".repeat(64) },
      { id: "c", type: "import", format: "step", name: "c", geom: "g", source: "/c.step" },
      { id: "d", type: "import", format: "3mf", name: "d", geom: "g", importerVersion: IMPORTER_VERSION - 1, sourceHash: "2".repeat(64), sourceEmbedded: true },
      { id: "e", type: "import", format: "stl", name: "e", geom: "g" },
    ] as Feature[] };
    // STEP is exact already; "e" has neither a path nor a copy
    expect(outdatedImports(d).map((f) => f.id)).toEqual(["a", "d"]);
  });

  it("offers the update only where the current importer reads the file differently", async () => {
    const { outdatedImports } = await import("./importUpdate");
    const { IMPORTER_CHANGED_AT } = await import("./importerVersion");
    const { MESH_IMPORT_FORMATS } = await import("./files");
    // Version 3 changed where a 3MF's parts land and nothing about the other
    // formats: an STL, OBJ or GLB of version 2 is what version 3 makes too.
    const v2 = { geom: "g", importerVersion: 2, sourceHash: "3".repeat(64), sourceEmbedded: true };
    const d: CadDocument = { parameters: {}, features: [
      { id: "stl", type: "import", format: "stl", name: "a", source: "/p/part.stl", ...v2 },
      { id: "obj", type: "import", format: "obj", name: "b", source: "/p/part.obj", ...v2 },
      { id: "glb", type: "import", format: "glb", name: "c", source: "/p/part.glb", ...v2 },
      { id: "3mf", type: "import", format: "3mf", name: "d", source: "/p/plate.3mf", ...v2 },
      { id: "stl1", type: "import", format: "stl", name: "e", source: "/p/old.stl", ...v2, importerVersion: 1 },
      // PART.STL before version 3: the reader refused the extension and the
      // import became a reference scan. That one is worth reading again.
      { id: "upper", type: "import", format: "stl", name: "f", source: "C:\\p\\PART.STL", ...v2, solid: false, meshOnly: true },
      // a scan of a lower-case file is a scan for its own reasons (too dense)
      { id: "scan", type: "import", format: "stl", name: "g", source: "/p/scan.stl", ...v2, solid: false, meshOnly: true },
      // PART.STL that did import as a solid (an ASCII STL always did)
      { id: "upperSolid", type: "import", format: "stl", name: "h", source: "/p/PART.STL", ...v2 },
      { id: "3mf3", type: "import", format: "3mf", name: "i", source: "/p/new.3mf", ...v2, importerVersion: 3 },
    ] as Feature[] };
    expect(outdatedImports(d).map((f) => f.id)).toEqual(["3mf", "stl1", "upper"]);
    // The table and the version move together: a bump that names no format
    // would offer nothing, and a format missing here would fall back to "always".
    expect(Math.max(...Object.values(IMPORTER_CHANGED_AT))).toBe(IMPORTER_VERSION);
    expect(Object.keys(IMPORTER_CHANGED_AT).sort()).toEqual([...MESH_IMPORT_FORMATS].sort());
  });

  it("describes each row in words, with the numbers that changed", async () => {
    const { describeCompareRow } = await import("./importUpdate");
    const label = describeCompareRow(rows[0]!, "Import 1");
    expect(label).toContain("Import 1");
    expect(label).toContain(t("file.importUpdate.verdict.changed"));
    expect(label).toMatch(/1,342/);
    expect(describeCompareRow(rows[1]!, "Chamfer 2")).toBe(
      t("file.importUpdate.row", { feature: "Chamfer 2", verdict: t("file.importUpdate.verdict.same"), detail: "" }).trim());
  });

  it("says where the model went when an update only moves it", async () => {
    const { describeCompareRow } = await import("./importUpdate");
    const state = { bodies: 2, faces: 12, volume: 9000, owned: 12, error: null, shaky: 0 };
    // a slicer plate: the same two cubes, now where the plate has them
    const moved: ImportCompareRow = { id: "imp", type: "import", verdict: "changed",
      before: { ...state, box: [-10, -10, -10, 10, 10, 10], centre: [0, 0, 0] },
      after: { ...state, box: [90, 90, -10, 155, 110, 10], centre: [105.555556, 100, 0] } };
    const said = describeCompareRow(moved, "Import plate");
    expect(said).toContain(t("file.importUpdate.verdict.changed"));
    expect(said).toContain(t("file.importUpdate.detail.moved", { distance: "158.134 mm" }));
    expect(said).toContain(t("file.importUpdate.detail.size", { from: "20 × 20 × 20", to: "65 × 20 × 20", unit: "mm" }));
    expect(said).not.toContain(t("file.importUpdate.detail.volume", { from: "9,000", to: "9,000" }));
    // moved as it is, no other number changed: the move is the whole detail
    const slid: ImportCompareRow = { ...moved,
      after: { ...state, box: [90, -10, -10, 110, 10, 10], centre: [100, 0, 0] } };
    expect(describeCompareRow(slid, "Import plate")).toBe(t("file.importUpdate.row", {
      feature: "Import plate", verdict: t("file.importUpdate.verdict.changed"),
      detail: t("file.importUpdate.detail.moved", { distance: "100 mm" }) }));
    // mirrored in place: the box is where it was, the centre of mass is not
    const turned: ImportCompareRow = { ...moved,
      before: { ...state, box: [-10, -10, -10, 10, 10, 10], centre: [-0.714286, -0.714286, -0.714286] },
      after: { ...state, box: [-10, -10, -10, 10, 10, 10], centre: [0.714286, -0.714286, -0.714286] } };
    expect(describeCompareRow(turned, "Import ell")).toBe(t("file.importUpdate.row", {
      feature: "Import ell", verdict: t("file.importUpdate.verdict.changed"),
      detail: t("file.importUpdate.detail.centre", { distance: "1.429 mm" }) }));
    // a reply without positions (an older sidecar) still reads as it did
    const bare: ImportCompareRow = { ...moved, before: state, after: { ...state, faces: 10 } };
    expect(describeCompareRow(bare, "Import plate")).toBe(t("file.importUpdate.row", {
      feature: "Import plate", verdict: t("file.importUpdate.verdict.changed"),
      detail: t("file.importUpdate.detail.faces", { from: "12", to: "10" }) }));
  });
});
