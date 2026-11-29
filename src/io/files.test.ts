import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import { DocumentStore } from "../document/store";
import type { GeometryBackend } from "../geometry/client";
import type { CadDocument, Feature, RebuildReply, RebuildResult } from "../types";
import { t } from "../i18n";

import { describeImportCapability, describeImportCheck, describeReferenceImport, describeSurfaceFit, extToFormat, extToImportFormat, importedBodyCount, looksLikeContainer, nearestPaletteSlot, needsUnassignedConfirm } from "./files";
import { Geometry } from "../geometry/client";
import insideOutFixture from "./__fixtures__/import-inside-out-box.json";
import offMeshFixture from "./__fixtures__/import-off-mesh-plain.json";

// Both mappers are TOTAL — an unrecognised extension silently becomes "step"
// rather than erroring. That is deliberate (the save dialog can hand back a bare
// name), but it means a format added to a dialog filter list and forgotten here
// writes a STEP file wearing the user's chosen extension, with no error anywhere.
// These tests exist to make that omission fail loudly instead.
describe("extToFormat", () => {
  it("maps every extension offered in the export dialog", () => {
    expect(extToFormat("/tmp/part.step")).toBe("step");
    expect(extToFormat("/tmp/part.stp")).toBe("step");
    expect(extToFormat("/tmp/part.stl")).toBe("stl");
    expect(extToFormat("/tmp/part.3mf")).toBe("3mf");
    expect(extToFormat("/tmp/part.glb")).toBe("glb");
  });

  it("is case-insensitive and survives dots in the path", () => {
    expect(extToFormat("/tmp/my.part.v2.GLB")).toBe("glb");
    expect(extToFormat("C:\\models\\a.b\\Part.Stl")).toBe("stl");
  });

  it("falls back to step for anything unknown", () => {
    expect(extToFormat("/tmp/part")).toBe("step");
    expect(extToFormat("/tmp/part.wat")).toBe("step");
  });
});

describe("extToImportFormat", () => {
  it("maps every extension offered in the import dialog", () => {
    expect(extToImportFormat("/tmp/a.stl")).toBe("stl");
    expect(extToImportFormat("/tmp/a.3mf")).toBe("3mf");
    expect(extToImportFormat("/tmp/a.step")).toBe("step");
    expect(extToImportFormat("/tmp/a.stp")).toBe("step");
    expect(extToImportFormat("/tmp/a.obj")).toBe("obj");
    expect(extToImportFormat("/tmp/a.brep")).toBe("brep");
    expect(extToImportFormat("/tmp/a.glb")).toBe("glb");
  });

  it("is case-insensitive", () => {
    expect(extToImportFormat("/tmp/A.GLB")).toBe("glb");
  });
});

// A v5 `.sindri` is a ZIP; builds that predate it must SAY so rather than
// showing a JSON syntax error, and must NOT drop the file from Recent while
// telling the user to upgrade. `openDocumentAtPath` and the welcome-screen
// wiring need Tauri + a DOM, neither of which this suite has (see
// vitest.config.ts: "no DOM/Tauri APIs mocked yet"), so the DECISION is
// unit-tested here and the wiring is left to the browser harness.
// NOT COVERED by any unit test: that welcome.ts actually skips forgetRecent on
// the "newerFormat" outcome. Stated rather than implied.
describe("looksLikeContainer", () => {
  // 0x50 0x4b 0x03 0x04 = "PK\x03\x04", a ZIP local-file header, followed by
  // bytes that are invalid UTF-8 (0xff 0xfe ...) — i.e. a realistic prefix.
  const zipBytes = new Uint8Array([
    0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x08, 0x00, 0x08, 0x00,
    0xff, 0xfe, 0x9c, 0x8d, 0xe2, 0x28, 0x00, 0x00,
  ]);

  // The whole diagnosis rests on one premise: plugin-fs decodes with a
  // NON-FATAL TextDecoder, so reading a zip as text SUCCEEDS (mangled) rather
  // than throwing, which is why JSON.parse is what fails and why we still have
  // the text to inspect. If that ever became fatal the read would throw first
  // and the friendly message would be unreachable — so pin the premise itself.
  it("decoding zip bytes as UTF-8 does not throw (the premise)", () => {
    expect(() => new TextDecoder().decode(zipBytes)).not.toThrow();
  });

  it("recognises a zip through that lossy decode", () => {
    expect(looksLikeContainer(new TextDecoder().decode(zipBytes))).toBe(true);
  });

  it("does not fire on a real document, or on ordinary corruption", () => {
    expect(looksLikeContainer('{ "version": 4, "features": [] }')).toBe(false);
    expect(looksLikeContainer("")).toBe(false);
    expect(looksLikeContainer("<!DOCTYPE html>")).toBe(false);
    expect(looksLikeContainer(" PK")).toBe(false); // leading space: not a header
  });
});

describe("nearestPaletteSlot", () => {
  // the shipped default palette
  const pal = [
    { name: "White", color: "#e8e8e8" },
    { name: "Black", color: "#202020" },
    { name: "Red", color: "#d23b30" },
    { name: "Blue", color: "#3050c8" },
  ];

  it("picks the exact slot when the colour is already in the palette", () => {
    expect(nearestPaletteSlot("#d23b30", pal)).toBe(2);
    expect(nearestPaletteSlot("#3050C8", pal)).toBe(3);
  });

  it("picks the perceptually closest slot for a colour that is not", () => {
    expect(nearestPaletteSlot("#ff0000", pal)).toBe(2); // crimson -> Red
    expect(nearestPaletteSlot("#0000aa", pal)).toBe(3); // navy -> Blue
    expect(nearestPaletteSlot("#fdfdfd", pal)).toBe(0); // near-white -> White
    expect(nearestPaletteSlot("#010101", pal)).toBe(1); // near-black -> Black
  });

  it("returns null rather than guessing on bad input", () => {
    expect(nearestPaletteSlot("#d23b30", [])).toBeNull();
    expect(nearestPaletteSlot("not-a-colour", pal)).toBeNull();
    expect(nearestPaletteSlot("#abc", pal)).toBeNull(); // 3-digit form unsupported
  });

  it("never invents a slot beyond the palette — it matches, never extends", () => {
    // the palette is the U1's 4 physical filament slots, not a display palette
    for (const c of ["#123456", "#00ff00", "#ffff00", "#7f7f7f"]) {
      const slot = nearestPaletteSlot(c, pal);
      expect(slot).not.toBeNull();
      expect(slot!).toBeGreaterThanOrEqual(0);
      expect(slot!).toBeLessThan(pal.length);
    }
  });
});

// --- export busy/cancel wiring (Wave 1.3) ------------------------------------
//
// Both export paths used to just `await` the backend. On a large document an
// export replays the whole feature history, so it runs as long as an import
// does — with nothing on screen to show it, and nothing for Cancel to attach
// to. These pin the two halves of the fix: the op is wrapped in runBusy, and it
// hands back its request id so a cancel targets THIS export rather than
// whatever ran most recently (the document stays editable meanwhile).
describe("export runs as a cancellable busy op", () => {
  const savePath = "/tmp/part.step";
  let reported: string[];

  beforeEach(() => {
    reported = [];
    // No jsdom in this project on purpose (see vitest.config.ts), so stand up
    // the one property exportModel's isTauri() probe reads, nothing more.
    // diagnostics/breadcrumbs.ts registers global handlers at MODULE scope
    // whenever `window` exists, so the stub needs those no-ops too.
    (globalThis as unknown as Record<string, unknown>).window = {
      __TAURI_INTERNALS__: {},
      addEventListener() {},
      removeEventListener() {},
    };
    vi.doMock("@tauri-apps/plugin-dialog", () => ({
      save: async () => savePath,
      open: async () => null,
      message: async (m: string) => void reported.push(m),
    }));
    vi.doMock("../ui/choice", () => ({
      choose: async () => null,
      listModal: async () => {},
    }));
  });

  afterEach(() => {
    vi.doUnmock("@tauri-apps/plugin-dialog");
    vi.doUnmock("../ui/choice");
    vi.resetModules();
    delete (globalThis as unknown as Record<string, unknown>).window;
  });

  // One box that built: an export needs a body on screen (see visibleModel).
  async function storeWith(exportImpl: GeometryBackend["export"]) {
    const backend = {
      async rebuild(): Promise<RebuildReply> {
        return { ok: true, result: {
          mesh: { positions: [0, 0, 0], indices: [0], faceIds: [0] }, edges: [],
          bbox: { min: [0, 0, 0], max: [1, 1, 1] },
          bodies: [{ id: "body1", name: "Body1", faceStart: 0, faceCount: 1 }],
        } };
      },
      async init() {}, onStatus() { return () => {}; }, connected: true,
      export: exportImpl,
    } as unknown as GeometryBackend;
    const store = new DocumentStore(backend, { parameters: {}, features: [
      { id: "f1", type: "box", length: 10, width: 10, height: 10 } as Feature] });
    await store.rebuildNow();
    return { backend, store };
  }

  it("is busy while exporting, and hands back an id a cancel can target", async () => {
    let busyDuring: { active: boolean; id: string | null } | null = null;
    const { backend, store } = await storeWith(async (_d, _f, _p, _o, onStarted) => {
      onStarted?.("req-42");
      busyDuring = { active: store.busyState.active, id: store.busyState.id };
      return { ok: true, path: savePath };
    });
    const { exportModel } = await import("./files");
    await exportModel(store, backend);

    expect(busyDuring).not.toBeNull();
    expect(busyDuring!.active).toBe(true);
    // the id is what makes Cancel target THIS op — without it cancelBusy is a no-op
    expect(busyDuring!.id).toBe("req-42");
    expect(store.busyState.active).toBe(false);  // always cleared
  });

  it("says nothing when the user cancels — that is not an error", async () => {
    const { backend, store } = await storeWith(async () => ({
      ok: false, cancelled: true, message: "export cancelled",
    }));
    const { exportModel } = await import("./files");
    await exportModel(store, backend);

    expect(reported).toEqual([]);   // no "Export failed: cancelled" dialog
    expect(store.busyState.active).toBe(false);
  });

  it("still reports a genuine failure", async () => {
    const { backend, store } = await storeWith(async () => ({ ok: false, message: "disk full" }));
    const { exportModel } = await import("./files");
    await exportModel(store, backend);

    expect(reported.join(" ")).toContain("disk full");
    expect(store.busyState.active).toBe(false);
  });

  it("clears busy even when the backend throws", async () => {
    const { backend, store } = await storeWith(async () => { throw new Error("socket died"); });
    const { exportModel } = await import("./files");
    await expect(exportModel(store, backend)).rejects.toThrow("socket died");
    expect(store.busyState.active).toBe(false);
  });
});

// --- an import and its build are ONE cancellable operation (464987ad) ---------
//
// Field report 464987ad: "Cancelling a mesh import does nothing; it keeps
// loading". The read was cancellable, but the minute-long part was the build
// that followed, a separate "Rebuilding" op: Cancel stopped it and left the
// import in the timeline, red ": cancelled" in the status, to be built again by
// the next edit, undo or reopen. These go in through importModel (File >
// Import) and stop it the way the timeline's Cancel button does, through
// store.cancelBusy().
describe("an import is one cancellable operation, its build included", () => {
  const path = "/tmp/head.stl";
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

  const okReply = (): RebuildReply => ({
    ok: true,
    result: {
      mesh: { positions: new Float32Array(0), indices: new Uint32Array(0), faceIds: new Uint32Array(0) },
      edges: [], bbox: { min: [0, 0, 0], max: [1, 1, 1] },
    } as unknown as RebuildResult,
  });

  /** A sidecar whose rebuilds of a document holding an import wait until
   *  cancelled, the way a minute-long mesh build does; any other rebuild
   *  answers at once. */
  function slowBuild() {
    const built: CadDocument[] = [];
    let release: ((r: RebuildReply) => void) | null = null;
    const backend = {
      async init() {}, onStatus() { return () => {}; }, connected: true,
      async importGeometry(_p: string, _f: string, onStarted?: (id: string) => void) {
        onStarted?.("imp-1");
        return { ok: true, name: "head", geom: "blob:head", solid: true };
      },
      rebuild(doc: CadDocument): Promise<RebuildReply> {
        built.push(doc);
        if (!doc.features.some((f) => f.type === "import")) return Promise.resolve(okReply());
        return new Promise((r) => { release = r; });
      },
      async cancel() {
        if (!release) return false;
        release({ ok: false, error: { message: "cancelled", code: "cancelled" } });
        release = null;
        return true;
      },
    } as unknown as GeometryBackend;
    return { backend, built, building: () => release !== null };
  }

  it("a Cancel during the build takes the import back out, as one", async () => {
    const { backend, built, building } = slowBuild();
    const store = new DocumentStore(backend, { parameters: {}, features: [] });
    const { importModel, cancelledImportPath } = await import("./files");
    const running = importModel(store, backend);
    await vi.waitFor(() => expect(building()).toBe(true));
    // one operation: the build carries the import's name, not "Rebuilding"
    expect(store.busyState.label).toBe(t("file.import.busy", { name: "head.stl" }));
    expect(await store.cancelBusy()).toBe(true);
    await running;

    expect(store.document.features, "the cancelled import stayed in the document").toEqual([]);
    expect(store.canUndo, "the withdrawn import left an undo step behind").toBe(false);
    expect(cancelledImportPath()).toBe(path);
    expect(reported).toEqual([]); // the user stopped it; nothing to report
    // the next build is of the document WITHOUT the import, so nothing loads it again
    await vi.waitFor(() => expect(built.at(-1)?.features ?? null).toEqual([]));
    await vi.waitFor(() => expect(store.buildState.building).toBe(false));
    expect(store.buildState.errorMessage).toBeNull();
  });

  it("an edit made while it built survives the withdrawal, and its undo no longer brings the import back", async () => {
    const { backend, built, building } = slowBuild();
    const store = new DocumentStore(backend, { parameters: {}, features: [] });
    const { importModel } = await import("./files");
    const running = importModel(store, backend);
    await vi.waitFor(() => expect(building()).toBe(true));
    // queues a rebuild behind the import's: it must not build the import again
    store.addFeature({ id: "box1", type: "box", length: 1, width: 1, height: 1 } as Feature);
    const sent = built.length;
    await store.cancelBusy();
    await running;
    await vi.waitFor(() => expect(store.buildState.building || store.busyState.active).toBe(false));
    expect(built.length).toBeGreaterThan(sent); // the box was built...
    expect(built.slice(sent).some((d) => d.features.some((f) => f.type === "import")),
      "a rebuild after the Cancel built the cancelled import again").toBe(false);

    expect(store.document.features.map((f) => f.id)).toEqual(["box1"]);
    store.undo(); // undoes the box, and must not resurrect the import with it
    expect(store.document.features).toEqual([]);
    expect(store.canUndo).toBe(false);
  });
});

// --- a new import keeps a hollow part's cavity --------------------------------
//
// The sidecar splits an imported solid's shells into bodies. A new import keeps
// a cavity with the shell around it only when its feature says `keepCavities`;
// a feature without it is one saved before, and keeps its old split so no body
// id moves. So the flag has to survive from the reply onto the saved feature.
describe("an import feature carries keepCavities from the sidecar", () => {
  beforeEach(() => {
    (globalThis as unknown as Record<string, unknown>).window = {
      __TAURI_INTERNALS__: {}, addEventListener() {}, removeEventListener() {},
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    };
    vi.doMock("@tauri-apps/plugin-dialog", () => ({ open: async () => "/tmp/hollow.stl", message: async () => {} }));
  });
  afterEach(() => {
    vi.doUnmock("@tauri-apps/plugin-dialog");
    vi.resetModules();
    delete (globalThis as unknown as Record<string, unknown>).window;
  });

  async function imported(reply: Record<string, unknown>) {
    const backend = {
      async init() {}, onStatus() { return () => {}; }, connected: true,
      async importGeometry() { return { ok: true, name: "hollow", geom: "blob:h", solid: true, ...reply }; },
      async rebuild(): Promise<RebuildReply> { return { ok: false, error: { message: "stub" } }; },
    } as unknown as GeometryBackend;
    const store = new DocumentStore(backend, { parameters: {}, features: [] });
    const { importModel } = await import("./files");
    await importModel(store, backend);
    return store.document.features[0] as Extract<Feature, { type: "import" }> | undefined;
  }

  it("is set on a new import", async () => {
    expect((await imported({ keepCavities: true }))?.keepCavities).toBe(true);
  });

  it("is left off when the sidecar does not send it", async () => {
    const f = await imported({});
    expect(f?.type).toBe("import");
    expect(f && "keepCavities" in f).toBe(false);
    expect(f && "noUnify" in f).toBe(false);
  });

  // The crash retry's bodies must never be merged on a rebuild (the merge is
  // what crashed the worker): `noUnify` is load-bearing like keepCavities.
  it("carries noUnify from the crash retry onto the feature", async () => {
    expect((await imported({ noUnify: true }))?.noUnify).toBe(true);
  });

  it("toasts what the import check did (an inside-out mesh turned round)", async () => {
    const toasts: string[] = [];
    vi.doMock("../ui/toast", () => ({ toast: (m: string) => void toasts.push(m) }));
    try {
      await imported({ importCheck: { rung: "R2", step: "fit", flipped: 1, recognise: true } });
    } finally {
      vi.doUnmock("../ui/toast");
    }
    expect(toasts).toContain(t("file.import.flipped", { count: 1, n: "1" }));
  });
});

// --- a failed import says why in the bug report (1c8e8de1) -------------------
//
// Field report 1c8e8de1: a STEP import on Windows sat at 44%, then failed, and
// the report filed straight after held no trace of the failure. An import error
// is shown in a native dialog, and only toasts fed the breadcrumb trail, so the
// one sentence that said what went wrong never reached the reporter's upload.
// This goes in through File > Import with a non-English UI: the dialog shows
// the translation, the trail keeps the English and the key, as a toast's does.
describe("a failed import is in the bug-report trail", () => {
  const path = "C:\\parts\\bracket.step";
  let reported: string[];

  beforeEach(() => {
    reported = [];
    (globalThis as unknown as Record<string, unknown>).window = {
      __TAURI_INTERNALS__: {},
      addEventListener() {},
      removeEventListener() {},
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

  it("records the dialog's reason, in English with its key", async () => {
    const backend = {
      async init() {}, onStatus() { return () => {}; }, connected: true,
      async importGeometry() {
        return { ok: false, message: "the geometry kernel crashed on this operation" };
      },
    } as unknown as GeometryBackend;
    const store = new DocumentStore(backend, { parameters: {}, features: [] });
    // the same module instances files.ts gets, so the locale switch reaches it
    const i18n = await import("../i18n");
    const { breadcrumbs } = await import("../diagnostics/breadcrumbs");
    const { importModel } = await import("./files");
    i18n.setLocale("qps-ploc");
    await importModel(store, backend);

    expect(reported, "the failure must still be shown").toHaveLength(1);
    expect(reported[0], "precondition: the dialog is in the UI language").not.toContain("Couldn't import");
    const trail = breadcrumbs().join("\n");
    expect(trail, "the import failure never reached the bug-report trail").toContain(
      "[error] Couldn't import bracket.step: the geometry kernel crashed on this operation <file.error.import>",
    );
    expect(store.document.features).toEqual([]);
  });
});

describe("a cancelled rebuild is not a failure", () => {
  it("keeps the last model and what was said about it, and changes no feature", async () => {
    let release: ((r: RebuildReply) => void) | null = null;
    const backend = {
      async init() {}, onStatus() { return () => {}; }, connected: true,
      rebuild: () => new Promise<RebuildReply>((r) => { release = r; }),
      async cancel() {
        release?.({ ok: false, error: { message: "cancelled", code: "cancelled" } });
        return true;
      },
    } as unknown as GeometryBackend;
    const box = { id: "box1", type: "box", length: 1, width: 1, height: 1 } as Feature;
    const store = new DocumentStore(backend, { parameters: {}, features: [] });
    store.addFeature(box);
    await vi.waitFor(() => expect(release).not.toBeNull());
    await store.cancelBusy();
    await vi.waitFor(() => expect(store.buildState.building).toBe(false));

    expect(store.buildState.cancelled).toBe(true);
    // it used to settle as an error reading "cancelled" (the red status line)
    expect(store.buildState.errorMessage).toBeNull();
    expect(store.document.features).toEqual([box]); // not an import: left alone
  });
});

// --- import capability warning (Wave 1.5) ------------------------------------
//
// The counts are known at import time, before the viewport is built. Saying
// nothing means the user discovers a 3,000-body document as a freeze and
// concludes the app is broken. The thresholds are MEASURED post-Phase-A on real
// WebKitGTK — 60 fps at 1,000 bodies, 27-37 at 3,060 — not guessed, so a test
// that pins them is pinning a measurement.
describe("describeImportCapability", () => {
  it("says nothing about a document that will be fine", () => {
    for (const n of [1, 7, 500, 999, 1000]) {
      expect(describeImportCapability(n)).toBeNull();
    }
  });

  it("warns gently just past the smooth limit", () => {
    const msg = describeImportCapability(1500);
    expect(msg).not.toBeNull();
    expect(msg!).toContain("1,500");
    expect(msg!).toMatch(/still works/i);   // reassures: not a refusal
    expect(msg!).not.toMatch(/27-37/);      // the harsher figure is for later
  });

  it("is blunt about a document past the slow limit, and says what still works", () => {
    const msg = describeImportCapability(3060);
    expect(msg).not.toBeNull();
    expect(msg!).toContain("3,060");
    expect(msg!).toContain("27-37 fps");    // the measured number, not a vague "slow"
    // The user needs to know this is a VIEWPORT limit, not a broken import —
    // otherwise the natural conclusion is that the file failed to load.
    expect(msg!).toMatch(/export/i);
  });

  it("never warns on a nonsense count", () => {
    expect(describeImportCapability(NaN)).toBeNull();
    expect(describeImportCapability(0)).toBeNull();
    expect(describeImportCapability(-5)).toBeNull();
  });
});

describe("importedBodyCount", () => {
  it("counts assembly leaves", () => {
    expect(importedBodyCount({ parts: [{ node: 0, faces: 6 }, { node: 1, faces: 8 }] })).toBe(2);
  });

  it("treats a file with no tree as one body", () => {
    // A plain STL/STEP carries no `parts`, and it still produces a body — a
    // count of 0 here would silently disable the warning for single-body files
    // and, worse, misreport the document.
    expect(importedBodyCount({})).toBe(1);
  });
});

// Field-reported 2026-08-21: a curated four-slot palette exported as one object
// on extruder 1, and NOTHING said so. The colour side of the project 3MF was
// correct all along — filament_colour carried all four — but no body had ever
// been bound to a slot, and the warning that exists for exactly that case never
// fired, because it was computed AFTER an awaited printer probe that rejects
// when the U1 is offline, unconfigured, or merely slower than 1.5s.
describe("print-project colour assignment warnings", () => {
  const backend = {
    async rebuild() { return { ok: false, error: { message: "stub" } }; },
    async init() {}, onStatus() { return () => {}; }, connected: true,
  } as unknown as GeometryBackend;

  const CUSTOM_PALETTE = [
    { name: "Lilac", color: "#B8ACD6" },
    { name: "Mint", color: "#96D8AF" },
    { name: "Coral", color: "#F99963" },
    { name: "Sky", color: "#B8CDE9" },
  ];

  function storeWithPalette(palette?: { name: string; color: string }[]) {
    const store = new DocumentStore(backend, { parameters: {}, features: [] });
    if (palette) store.load(JSON.stringify({ version: 5, parameters: {}, features: [], palette }));
    return store;
  }

  afterEach(() => {
    vi.doUnmock("../print/printerClient");
    vi.doUnmock("../ui/toast");
    vi.resetModules();
  });

  it("still reports unassigned bodies when the printer never answers", async () => {
    // THE REGRESSION. The printer probe rejects, exactly as an offline U1 makes
    // it. The unassigned count needs no printer, so it must survive that.
    vi.doMock("../print/printerClient", () => ({
      activePrinterId: () => "u1",
      printerFilaments: async () => { throw new Error("offline"); },
    }));
    const toasts: string[] = [];
    vi.doMock("../ui/toast", () => ({ toast: (m: string) => void toasts.push(m) }));

    const { warnPrintAssignments } = await import("./files");
    await warnPrintAssignments(storeWithPalette(CUSTOM_PALETTE), ["b1"]);

    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toContain("1 body is unassigned");
  });

  it("says nothing when every body is assigned and the printer is unreachable", async () => {
    // The counter-check: making the warning printer-independent must not make it
    // fire on a correctly-assigned document.
    vi.doMock("../print/printerClient", () => ({
      activePrinterId: () => "u1",
      printerFilaments: async () => { throw new Error("offline"); },
    }));
    const toasts: string[] = [];
    vi.doMock("../ui/toast", () => ({ toast: (m: string) => void toasts.push(m) }));

    const { warnPrintAssignments } = await import("./files");
    const store = storeWithPalette(CUSTOM_PALETTE);
    store.setBodyColorSlot("b1", 2);
    await warnPrintAssignments(store, ["b1"]);

    expect(toasts).toEqual([]);
  });

  it("reports both halves when the printer DOES answer", async () => {
    vi.doMock("../print/printerClient", () => ({
      activePrinterId: () => "u1",
      printerFilaments: async () => ({ 0: { present: false } }),
    }));
    const toasts: string[] = [];
    vi.doMock("../ui/toast", () => ({ toast: (m: string) => void toasts.push(m) }));

    const { warnPrintAssignments } = await import("./files");
    await warnPrintAssignments(storeWithPalette(CUSTOM_PALETTE), ["b1"]);

    expect(toasts[0]).toContain("slot 1 has no filament loaded");
    expect(toasts[0]).toContain("1 body is unassigned");
  });
});

describe("needsUnassignedConfirm", () => {
  const backend = {
    async rebuild() { return { ok: false, error: { message: "stub" } }; },
    async init() {}, onStatus() { return () => {}; }, connected: true,
  } as unknown as GeometryBackend;
  const CUSTOM = [{ name: "Lilac", color: "#B8ACD6" }, { name: "Mint", color: "#96D8AF" }];

  function storeWithPalette(palette?: { name: string; color: string }[]) {
    const store = new DocumentStore(backend, { parameters: {}, features: [] });
    if (palette) store.load(JSON.stringify({ version: 5, parameters: {}, features: [], palette }));
    return store;
  }

  it("prompts when a curated palette has no assignments at all", () => {
    expect(needsUnassignedConfirm(storeWithPalette(CUSTOM), ["b1", "b2"])).toBe(true);
  });

  it("stays quiet once ANY body is assigned", () => {
    // One assignment means the user knows the mechanism; the post-export toast
    // still names the bodies they missed. Prompting again would be a nag.
    const store = storeWithPalette(CUSTOM);
    store.setBodyColorSlot("b2", 1);
    expect(needsUnassignedConfirm(store, ["b1", "b2"])).toBe(false);
  });

  it("never prompts on an untouched default palette", () => {
    // The ordinary single-colour export must not grow a dialog.
    expect(needsUnassignedConfirm(storeWithPalette(), ["b1"])).toBe(false);
  });

  it("never prompts with no bodies", () => {
    expect(needsUnassignedConfirm(storeWithPalette(CUSTOM), [])).toBe(false);
  });
});

describe("needsUnassignedConfirm and face-level color", () => {
  const backend = {
    async rebuild() { return { ok: false, error: { message: "stub" } }; },
    async init() {}, onStatus() { return () => {}; }, connected: true,
  } as unknown as GeometryBackend;
  const CUSTOM = [{ name: "Lilac", color: "#B8ACD6" }, { name: "Mint", color: "#96D8AF" }];

  function storeWithFacePaint(slots: (number | null)[]) {
    const store = new DocumentStore(backend, { parameters: {}, features: [] });
    store.load(JSON.stringify({ version: 5, parameters: {}, features: [], palette: CUSTOM }));
    // buildState is what the sidecar filled in; textureColorSlots is its dense
    // per-face palette-slot array (main.ts:computeTexturePaint paints from it).
    // buildState is a getter on the prototype; shadow it with an own property
    // rather than reaching for a private field name that could be renamed.
    Object.defineProperty(store, "buildState", {
      configurable: true,
      get: () => ({
        result: { bodies: [{ id: "b1", name: "Body1", faceStart: 0, faceCount: slots.length, textureColorSlots: slots }] },
      }),
    });
    return store;
  }

  it("does not warn when a texture colors faces but no body is assigned", () => {
    // The field document exactly: a curated palette, zero body assignments, and
    // three textured faces carrying slots. Since the project writer emits
    // per-triangle paint_color this DOES print in color, so warning would be
    // the same lie the prompt exists to prevent, inverted.
    expect(needsUnassignedConfirm(storeWithFacePaint([null, 2, null, 0]), ["b1"])).toBe(false);
  });

  it("still warns when the faces carry no slots at all", () => {
    expect(needsUnassignedConfirm(storeWithFacePaint([null, null]), ["b1"])).toBe(true);
  });
});

// --- surface fitting on mesh import (GH #49) ---------------------------------
//
// The fitter is silent by design: it either recognises curved surfaces or leaves
// them faceted, and either way the import "works". The toast is the only place
// the user learns WHICH happened, so an import that quietly stayed faceted (and
// will therefore refuse a press/pull on that wall) must not read the same as one
// that came back fully editable. Both counts are quoted for that reason.
//
// Every key is optional: a backend that predates the fitter, and a STEP import,
// send none of them, and that has to stay silent rather than claiming zero.
describe("describeSurfaceFit", () => {
  it("says nothing when the reply carries no fitting counts", () => {
    expect(describeSurfaceFit({})).toBeNull();
  });

  it("says nothing when nothing was recognised", () => {
    // Today's faceted import. Claiming "0 curved surfaces" on every STL would be
    // noise, so the release notes promise a message only when something WAS
    // recognised. Note what this costs: a mesh whose curves are all cones or
    // spheres comes back like this and most of its faces will refuse
    // Press/Pull, with no warning until the user tries one. If that trade is
    // ever reversed, the new branch goes AFTER the fitSkipped lookup — a
    // declined fit also has faceted > 0, and preempting it would replace a true
    // sentence with a false one.
    expect(describeSurfaceFit({ fitted: 0, faceted: 120 })).toBeNull();
  });

  it("quotes both counts when part of the body stayed faceted", () => {
    const msg = describeSurfaceFit({ fitted: 12, faceted: 3587 });
    expect(msg).not.toBeNull();
    expect(msg!).toContain("12 curved surfaces");
    expect(msg!).toContain("3,587");              // thousands separator, like the capability toast
    expect(msg!).toMatch(/stayed faceted/);
    expect(msg!).not.toContain("—");              // house style: no em-dashes
  });

  it("does not claim leftovers when the whole body was recognised", () => {
    const msg = describeSurfaceFit({ fitted: 1, faceted: 0 });
    expect(msg).not.toBeNull();
    expect(msg!).toContain("1 curved surface.");  // singular, not "1 curved surfaces"
    expect(msg!).not.toMatch(/1 faces/);
    expect(msg!).toMatch(/No faces stayed faceted/i);
  });

  it("reads naturally for a single leftover face", () => {
    const msg = describeSurfaceFit({ fitted: 2, faceted: 1 });
    expect(msg!).toContain("1 face stayed faceted");
    expect(msg!).not.toContain("1 faces");
  });

  it("gives the one reason the sidecar sends its own sentence", () => {
    // "checks" is the ONLY reason `_fit_surfaces` writes, and the sidecar's own
    // test pins it reaching the reply. This leg is the copy check for the
    // sentence a user can actually be shown.
    const checks = describeSurfaceFit({ fitSkipped: "checks" });
    expect(checks).not.toBeNull();
    expect(checks!).toMatch(/faceted/);
    expect(checks!).not.toContain("—");           // house style: no em-dashes
  });

  it("renders the forward-compatible reasons distinctly, though none is sent yet", () => {
    // "dense" and "coarse" are the plan's other two reasons and nothing in the
    // sidecar emits either, so no user has seen these strings. They are kept so
    // a newer sidecar that grows a density screen renders without a frontend
    // change; this leg only guarantees they would not collide or read as one
    // vague sentence. It is NOT coverage of shipped behaviour.
    const dense = describeSurfaceFit({ fitSkipped: "dense" });
    const coarse = describeSurfaceFit({ fitSkipped: "coarse" });
    const checks = describeSurfaceFit({ fitSkipped: "checks" });
    for (const m of [dense, coarse]) {
      expect(m).not.toBeNull();
      expect(m!).toMatch(/faceted/);
      expect(m!).not.toContain("—");
    }
    // Distinct on purpose: "too dense to look", "too coarse to be sure" and
    // "the fit failed its checks" are three different things to do about it.
    expect(new Set([dense, coarse, checks]).size).toBe(3);
  });

  it("stays quiet on a skip reason it does not know", () => {
    // A reason added in the sidecar later must not surface as a half-sentence.
    expect(describeSurfaceFit({ fitSkipped: "banana" })).toBeNull();
  });

  it("never reports a nonsense count", () => {
    expect(describeSurfaceFit({ fitted: NaN, faceted: 3 })).toBeNull();
    expect(describeSurfaceFit({ fitted: -3, faceted: 5 })).toBeNull();
    // An unusable leftover count degrades to the recognised sentence rather
    // than printing "NaN faces stayed faceted".
    const msg = describeSurfaceFit({ fitted: 4, faceted: NaN });
    expect(msg).not.toBeNull();
    expect(msg!).toContain("4 curved surfaces");
    expect(msg!).not.toMatch(/NaN/);
    expect(msg!).not.toMatch(/faceted/);
  });
});

// These meshes used to be REFUSED, with a sentence saying why. They now import
// as read-only reference geometry instead, which is only the better trade if
// the explanation survives the change: a body that silently refuses every
// modelling operation reads as the app being broken, and the user has no way to
// discover that Thicken is the way out. So this message is not decoration, it
// is the half of the degrade that makes it defensible.
describe("describeReferenceImport", () => {
  it("words a scan on its own, without the Thicken advice that is false for it", () => {
    const msg = describeReferenceImport({ reference: { why: "tooManyTriangles", triangles: 700000, limit: 150000 } });
    expect(msg).toContain("reference scan");
    expect(msg).not.toContain("Thicken");
    expect(msg).not.toContain("{");
  });

  it("still says it is a scan when the counts did not arrive", () => {
    const msg = describeReferenceImport({ reference: { why: "tooManyTriangles" } });
    expect(msg).toContain("reference scan");
    expect(msg).not.toContain("{");
  });

  it("words a solid-build failure as a scan too, without claiming a density cause", () => {
    // Field case: a mesh UNDER the triangle cap whose sewing step still failed
    // (a real scan's degenerate/self-intersecting triangles). Must read like
    // the other scan wording, and never mention triangle counts it does not
    // have a true cause for.
    const msg = describeReferenceImport({ reference: { why: "failedToBuildSolid", triangles: 148512 } });
    expect(msg).toContain("reference scan");
    expect(msg).not.toContain("Thicken");
    expect(msg).not.toContain("{");
  });

  it("words a worker crash during import as a scan too, never as a kernel crash", () => {
    // Field TA f70e9cf7: the solid build took the whole geometry worker down
    // (native OCCT crash, no Python exception). The sidecar retries as a scan
    // on the respawned worker; the toast must say so, not "the geometry kernel
    // crashed on this operation" (that string must never reach the user).
    const msg = describeReferenceImport({ reference: { why: "workerCrashed", triangles: 148512 } });
    expect(msg).toContain("reference scan");
    expect(msg).not.toContain("Thicken");
    expect(msg).not.toContain("{");
    expect(msg).not.toContain("the geometry kernel crashed on this operation");
  });

  it("says nothing for an import that stayed editable", () => {
    expect(describeReferenceImport({})).toBeNull();
  });

  it("explains a mesh with nothing recognisable in it, and points at Thicken", () => {
    // The field file that forced this change: House-opgeruimd.stl, 21,326
    // distinct facet directions against a limit of 20,000.
    const msg = describeReferenceImport({
      reference: { why: "tooManyFacetDirections", directions: 21326 },
    });
    expect(msg).not.toBeNull();
    expect(msg!).toContain("21,326");             // thousands separator
    expect(msg!).toMatch(/reference geometry/i);
    expect(msg!).toMatch(/thicken/i);             // the way out has to be named
    expect(msg!).not.toContain("—");              // house style: no em-dashes
  });

  it("names which body is at fault only when there is more than one", () => {
    const multi = describeReferenceImport({
      reference: { why: "tooManyFaces", faces: 7413, limit: 2000, bodyIndex: 2, bodyCount: 3 },
    });
    expect(multi!).toMatch(/body 2 of 3/i);
    expect(multi!).toContain("7,413");

    // "body 1 of 1" would be noise, so a single-body file gets the plain wording.
    const single = describeReferenceImport({
      reference: { why: "tooManyFaces", faces: 7413, limit: 2000 },
    });
    expect(single).not.toBeNull();
    expect(single!).not.toMatch(/body \d+ of/i);
    expect(single!).toContain("7,413");
  });

  it("keeps the viewport backstop distinct from the editability judgement", () => {
    // MAX_IMPORT_FACES asks "is this ONE body a clean CAD part"; the total gate
    // asks "can we draw all of it at once". They are different problems with
    // different answers, so they must not read as one vague sentence.
    const perBody = describeReferenceImport({
      reference: { why: "tooManyFaces", faces: 7413, limit: 2000 },
    });
    const total = describeReferenceImport({
      reference: { why: "tooManyTotalFaces", faces: 44000, bodies: 50, limit: 20000 },
    });
    expect(total!).toContain("44,000");
    expect(total!).toMatch(/50 bodies/);
    expect(perBody).not.toBe(total);
  });

  it("stays quiet on a reason it cannot word, rather than showing a raw key", () => {
    // A newer sidecar may grow a fourth gate. The caller is a toast on a
    // SUCCESSFUL import, so an unknown reason must degrade to silence; showing
    // "file.import.reference.whatever" would be worse than saying nothing.
    const msg = describeReferenceImport({ reference: { why: "somethingNewer", faces: 9 } });
    expect(msg).toBeNull();
  });

  it("still says the body is read-only when the counts did not arrive", () => {
    // A known reason with missing numbers: the half of the message that matters
    // (this is reference geometry, use Thicken) does not depend on them.
    const msg = describeReferenceImport({ reference: { why: "tooManyFaces" } });
    expect(msg).not.toBeNull();
    expect(msg!).toMatch(/reference geometry/i);
    expect(msg!).toMatch(/thicken/i);
  });

  it("explains a replaned mesh that came out fast and small and still open", () => {
    // The one reason that is NOT about passing a limit, and the only one with no
    // counts at all. A user who just watched a 128,838-triangle file open in
    // seconds as 404 faces needs to be told why it is still read-only, or the
    // speed reads as the app having silently thrown their model away.
    const msg = describeReferenceImport({ reference: { why: "notWatertight" } });
    expect(msg).not.toBeNull();
    expect(msg!).toMatch(/gaps/i);
    expect(msg!).toMatch(/reference geometry/i);
    expect(msg!).toMatch(/thicken/i);
    expect(msg!).not.toContain("—");              // house style: no em-dashes
    // and it must not borrow the limit reasons' wording: nothing was too much here
    expect(msg!).not.toMatch(/too detailed|limit/i);
  });
});


// --- the import gate (M2) -----------------------------------------------------
//
// The sidecar's gate refuses a result that does not match the mesh and ships the
// next rung down, or, when every rung is refused, a reference scan that says
// which check refused it. Each of these sentences is the only thing that tells
// the user why the import came back the way it did.
const CHECK_CODES = [
  "checkInvalid", "checkSlit", "checkPointLoop", "checkOffMesh", "checkFacetOff", "checkSurfaceOff",
  "checkLooseTolerance", "checkOpened", "checkLostPart", "checkEmptySolid", "checkInsideOut",
  "checkInsideOutside", "checkVolume", "checkError",
];

describe("describeReferenceImport: a failed import check", () => {
  for (const code of CHECK_CODES) {
    it(`words ${code} as the reason`, () => {
      const msg = describeReferenceImport({ reference: { why: "failedCheck", triangles: 900, code, dVertMax: 0.0254 } });
      expect(msg).toContain(t(`file.import.check.${code}`, { d: "0.025" }));
      expect(msg).toContain("reference scan");
      expect(msg).not.toContain("{");
    });
  }

  it("quotes the distance at two significant digits", () => {
    const msg = describeReferenceImport({ reference: { why: "failedCheck", code: "checkOffMesh", dVertMax: 0.025437 } });
    expect(msg).toContain("0.025 mm");
  });

  it("still says it is a scan for a code it does not know, never silence", () => {
    const msg = describeReferenceImport({ reference: { why: "failedCheck", code: "checkSomethingNew" } });
    expect(msg).toBe(t("file.import.reference.failedCheckPlain"));
  });

  it("words the unmerged faces of the raw sew", () => {
    const msg = describeReferenceImport({ reference: { why: "unmerged", faces: 10200, limit: 2000 } });
    expect(msg).toContain("10,200");
    expect(msg).toContain("merge");
    expect(msg).not.toContain("{");
  });

  it("does not talk about recognising curves after the curves were dropped", () => {
    const faces = describeReferenceImport({ reference: { why: "tooManyFaces", faces: 3413, limit: 2000 }, fitSkipped: "offMesh" });
    expect(faces).toContain(t("file.import.reference.tooManyFacesFlat", { n: "3,413", limit: "2,000" }));
    expect(faces).not.toContain("recognised");
    const dirs = describeReferenceImport({ reference: { why: "tooManyFacetDirections", directions: 30000 }, fitSkipped: "offMesh" });
    expect(dirs).toContain(t("file.import.reference.tooManyFacetDirectionsFlat", { n: "30,000" }));
    expect(dirs).not.toContain("recognise as a curve");
  });
});

describe("describeReferenceImport: the crash retry and a refused fit", () => {
  // The crash retry ships the raw sew without recognising anything: over the
  // face limit it says the triangles could not be merged, never "I recognised
  // the curved surfaces I could".
  it("words a safe retry over the face limit as unmerged", () => {
    const msg = describeReferenceImport({ reference: { why: "unmerged", faces: 2532, limit: 2000 } });
    expect(msg).toContain(t("file.import.reference.unmerged", { n: "2,532", limit: "2,000" }));
    expect(msg).not.toContain(t("file.import.reference.tooManyFaces", { n: "2,532", limit: "2,000" }));
  });

  it("uses the flat wording after a fit that failed its checks", () => {
    const msg = describeReferenceImport({ reference: { why: "tooManyFaces", faces: 2532, limit: 2000 }, fitSkipped: "checks" });
    expect(msg).toContain(t("file.import.reference.tooManyFacesFlat", { n: "2,532", limit: "2,000" }));
  });
});

describe("describeSurfaceFit: a fit refused for distance", () => {
  it("says how far off the fit was", () => {
    const msg = describeSurfaceFit({ fitted: 0, faceted: 84, fitSkipped: "offMesh", fitOffMm: 0.0154 });
    expect(msg).toBe(t("file.import.fitSkipped.offMesh", { d: "0.015" }));
  });

  it("says it without a number when none came", () => {
    expect(describeSurfaceFit({ fitSkipped: "offMesh" })).toBe(t("file.import.fitSkipped.offMeshPlain"));
  });
});

describe("describeImportCheck", () => {
  it("says nothing for an ordinary import", () => {
    expect(describeImportCheck({})).toEqual([]);
    expect(describeImportCheck({ importCheck: { flipped: 0, recognise: true } })).toEqual([]);
  });

  it("says one inside-out mesh was turned round, and how many parts", () => {
    expect(describeImportCheck({ importCheck: { flipped: 1 } })).toEqual([t("file.import.flipped", { count: 1, n: "1" })]);
    const three = describeImportCheck({ importCheck: { flipped: 3 } })[0];
    expect(three).toContain("3 parts");
  });

  it("says how many through-cuts the profile pass rebuilt, and only when it rebuilt any", () => {
    expect(describeImportCheck({ importCheck: { profiles: 0 } })).toEqual([]);
    expect(describeImportCheck({ importCheck: { profiles: 61 } }))
      .toEqual([t("file.import.profiles", { count: 61, n: "61" })]);
    expect(t("file.import.profiles", { count: 61, n: "61" })).toBe("I rebuilt 61 through-cuts as exact outlines.");
    expect(t("file.import.profiles", { count: 1, n: "1" })).toBe("I rebuilt 1 through-cut as an exact outline.");
  });

  it("says the crash retry imported without simplifying faces", () => {
    expect(describeImportCheck({ importCheck: { recognise: false } })).toEqual([t("file.import.recognitionOff")]);
  });
});

// The fixtures are payloads the SIDECAR wrote (test_import_gate.py): fed
// through the real client whitelist and the describers importPath uses, they
// must produce the toast text. A field the whitelist drops fails here.
describe("sidecar import payloads through the client and the describers", () => {
  function through(payload: unknown) {
    const g = new Geometry();
    (g as unknown as { call: () => Promise<unknown> }).call = async () => ({ ok: true, result: payload });
    return g.importGeometry("/x/part.stl", "stl");
  }

  it("an inside-out box: the flipped toast", async () => {
    const r = await through(insideOutFixture);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(describeImportCheck(r)).toEqual([t("file.import.flipped", { count: 1, n: "1" })]);
    expect(describeReferenceImport(r)).toBeNull();
  });

  it("a fit off the mesh: the offMesh toast with its distance", async () => {
    const r = await through(offMeshFixture);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const msg = describeSurfaceFit(r);
    expect(msg).toContain(t("file.import.fitSkipped.offMesh", { d: "0.015" }));
    expect(r.importCheck?.step).toBe("plain");
  });
});
