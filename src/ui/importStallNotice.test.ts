// "Wait, or Stop?" for an import (Thomas, 2026-11-21). An import that went
// quiet past its stall budget was stopped there, because the app had no
// question to ask for an import; on a slow laptop that can be a read that was
// working fine. Past the budget the sidecar now keeps waiting while the app is
// connected, and its frames say how long the import has been quiet, which file
// it is, and how many seconds a Wait buys.
//
// These follow that signal from the socket frame to what the user reads and
// presses: the client hands the stall on, the store holds it only while it is
// true, the toast names the file, the minutes and the extension, Wait sends the
// sidecar's `wait` op for THIS import, and Stop is the busy op's cancel, which
// leaves nothing in the document. The last block enters where the user does:
// File > Import, through the real websocket client.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Geometry, type GeometryBackend, type ImportStall } from "../geometry/client";
import { DocumentStore } from "../document/store";
import { t } from "../i18n";
import { ImportStallNotice, importStallNoticeText, importStallWaitLabel, wireImportStallNotice } from "./stallNotice";
import type { ToastOptions } from "./toast";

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
  /** A frame from the sidecar. */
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

function noticeHarness() {
  const shown: { message: string; opts: ToastOptions; dismissed: boolean }[] = [];
  const wait = vi.fn();
  const stop = vi.fn();
  const n = new ImportStallNotice((message, opts) => {
    const rec = { message, opts, dismissed: false };
    shown.push(rec);
    return () => { rec.dismissed = true; };
  }, wait, stop);
  return { n, shown, wait, stop };
}

const stall = (seconds: number, wait = 300, name: string | null = "bracket.stl", target = "imp-1"): ImportStall =>
  ({ target, seconds, wait, name });

describe("a stalled import: the client hands the stall on", () => {
  beforeEach(() => {
    FakeSocket.made = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("window", { setTimeout, clearTimeout });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("passes seconds, the extension and the name past the budget, and null before and after", () => {
    const { g, sock } = connected();
    const seen: (ImportStall | null)[] = [];
    g.onOpProgress((_pct, _label, stalled) => seen.push(stalled));
    const frame = (o: object) => sock.frame({ id: "r1", status: "importing", phase: 3, label: "Checking the result", attempt: 0, ...o });
    frame({ pct: 89 });
    frame({ pct: 89, stalled: 185, wait: 300, name: "bracket.stl" });
    frame({ pct: 89, stalled: 186 }); // an older sidecar: no extension, no name
    frame({ pct: 90 }); // inside the Wait, or moved on
    expect(seen).toEqual([
      null,
      { target: "r1", seconds: 185, wait: 300, name: "bracket.stl" },
      { target: "r1", seconds: 186, wait: 0, name: null },
      null,
    ]);
  });

  it("sends Wait for the import it names, and keeps the cancel fallback on the import", async () => {
    const { g, sock } = connected();
    void g.importGeometry("/tmp/bracket.stl", "stl");
    const imp = sock.sent.at(-1)!;
    const waiting = g.keepWaiting(imp.id as string);
    const req = sock.sent.at(-1)!;
    expect(req).toMatchObject({ op: "wait", target: imp.id });
    sock.frame({ id: req.id, ok: true, result: { waiting: true, seconds: 300 } });
    expect(await waiting).toBe(300);
    // the wait request is not a "heavy op": a cancel with no target still
    // names the import, not the wait
    const cancelling = g.cancel();
    const c = sock.sent.at(-1)!;
    expect(c).toMatchObject({ op: "cancel", target: imp.id });
    sock.frame({ id: c.id, ok: true, result: { cancelled: false } });
    await cancelling;
    // a sidecar that took nothing
    const late = g.keepWaiting("imp-7");
    const r2 = sock.sent.at(-1)!;
    sock.frame({ id: r2.id, ok: true, result: { waiting: false, seconds: 0 } });
    expect(await late).toBeNull();
  });
});

describe("a stalled import: the store holds the stall only while it is true", () => {
  type Fn = (pct: number, label: string, s: ImportStall | null, id: string) => void;
  function store() {
    const listeners: Fn[] = [];
    const keepWaiting = vi.fn(async () => 300);
    const cancel = vi.fn(async () => true);
    const be = {
      async rebuild() { return { ok: false, error: { message: "stub" } }; },
      async init() {},
      onStatus() { return () => {}; },
      onOpProgress(fn: Fn) { listeners.push(fn); return () => {}; },
      keepWaiting,
      cancel,
      connected: true,
    } as unknown as GeometryBackend;
    return { s: new DocumentStore(be, { parameters: {}, features: [] }), listeners, keepWaiting, cancel };
  }

  it("records it while the import runs, drops it on a quiet frame and when the import ends", async () => {
    const { s, listeners } = store();
    let release!: () => void;
    const running = s.runBusy("Importing bracket.stl", (onStarted) => {
      onStarted("imp-1");
      return new Promise<void>((r) => { release = r; });
    });
    listeners.forEach((fn) => fn(89, "Checking the result", stall(185), "imp-1"));
    expect(s.busyState.stalled).toEqual(stall(185));
    listeners.forEach((fn) => fn(90, "Checking the result", null, "imp-1"));
    expect(s.busyState.stalled).toBeNull();
    listeners.forEach((fn) => fn(90, "Checking the result", stall(200), "imp-1"));
    release();
    await running;
    expect(s.busyState.active).toBe(false);
    expect(s.busyState.stalled ?? null).toBeNull();
  });

  it("Wait asks the sidecar for THIS import and takes the question down at once", async () => {
    const { s, listeners, keepWaiting } = store();
    let release!: () => void;
    const running = s.runBusy("Importing bracket.stl", (onStarted) => {
      onStarted("imp-1");
      return new Promise<void>((r) => { release = r; });
    });
    expect(await s.waitImport("imp-1")).toBeNull(); // nothing is stalled: nothing to answer
    expect(keepWaiting).not.toHaveBeenCalled();
    listeners.forEach((fn) => fn(89, "Checking the result", stall(185), "imp-1"));
    expect(await s.waitImport("imp-2")).toBeNull(); // not the import that asked
    expect(keepWaiting).not.toHaveBeenCalled();
    const p = s.waitImport("imp-1");
    expect(s.busyState.stalled).toBeNull();
    expect(await p).toBe(300);
    expect(keepWaiting).toHaveBeenCalledWith("imp-1");
    release();
    await running;
  });

  it("keeps the question on the import that asked while another op is busy", async () => {
    const { s, listeners, keepWaiting, cancel } = store();
    let releaseImport!: () => void;
    const importing = s.runBusy("Importing bracket.stl", (onStarted) => {
      onStarted("imp-1");
      return new Promise<void>((r) => { releaseImport = r; });
    });
    // the user starts something else: it takes the busy state over
    let releaseOther!: () => void;
    const other = s.runBusy("Rebuilding", () => new Promise<void>((r) => { releaseOther = r; }));
    listeners.forEach((fn) => fn(89, "Checking the result", stall(185), "imp-1"));
    expect(s.busyState.stalled?.target).toBe("imp-1");
    // a frame for some other request without a stall leaves it standing
    listeners.forEach((fn) => fn(10, "Reading file", null, "imp-2"));
    expect(s.busyState.stalled?.target).toBe("imp-1");
    // the other op ends first: the import is still asking
    releaseOther();
    await other;
    expect(s.busyState.stalled?.target).toBe("imp-1");
    expect(await s.stopImport("imp-1")).toBe(true);
    expect(cancel).toHaveBeenCalledWith("imp-1");
    expect(s.busyState.stalled ?? null).toBeNull();
    listeners.forEach((fn) => fn(89, "Checking the result", stall(200), "imp-1"));
    expect(await s.waitImport("imp-1")).toBe(300);
    expect(keepWaiting).toHaveBeenCalledWith("imp-1");
    releaseImport();
    await importing;
    expect(s.busyState.stalled ?? null).toBeNull();
  });
});

describe("a stalled import: the question the user reads", () => {
  it("names the file, the minutes and what Wait buys", () => {
    const text = importStallNoticeText(stall(185));
    expect(text).toContain("bracket.stl");
    expect(text).toContain("over 3 minutes");
    expect(text).not.toMatch(/\bwe\b|—/i);
    expect(importStallNoticeText(stall(70))).toContain("for over a minute");
    expect(importStallNoticeText(stall(185, 300, null))).toContain("This import");
    expect(importStallWaitLabel(stall(185, 300))).toBe("Wait 5 more minutes");
    expect(importStallWaitLabel(stall(185, 540))).toBe("Wait 9 more minutes");
    expect(importStallWaitLabel(stall(185, 60))).toBe("Wait 1 more minute");
  });

  it("asks once per quiet spell, sticky, with Wait and Stop wired", () => {
    const { n, shown, wait, stop } = noticeHarness();
    n.update({ stalled: stall(181) });
    n.update({ stalled: stall(182) });
    expect(shown).toHaveLength(1);
    const { opts } = shown[0]!;
    expect(opts.timeout).toBe(0);
    expect(opts.action?.label).toBe("Wait 5 more minutes");
    expect(opts.secondaryAction?.label).toBe(t("common.stop"));
    opts.action!.onClick();
    expect(wait).toHaveBeenCalledWith(stall(181));
    opts.secondaryAction!.onClick();
    expect(stop).toHaveBeenCalledWith(stall(181));
    // a click closed the toast: the next stalled frame asks again
    n.update({ stalled: stall(183) });
    expect(shown).toHaveLength(2);
  });

  it("asks anew when a different import is the one stalled", () => {
    const { n, shown } = noticeHarness();
    n.update({ stalled: stall(181, 300, "a.stl", "imp-1") });
    n.update({ stalled: stall(181, 300, "b.stl", "imp-2") });
    expect(shown[0]!.dismissed).toBe(true);
    expect(shown).toHaveLength(2);
    expect(shown[1]!.message).toContain("b.stl");
  });

  it("takes the question down when a frame comes without it, and asks again later", () => {
    const { n, shown } = noticeHarness();
    n.update({ stalled: stall(181) });
    n.update({ stalled: null }); // moved on, or inside a Wait
    expect(shown[0]!.dismissed).toBe(true);
    n.update({ stalled: stall(490) }); // still quiet after the extension
    expect(shown).toHaveLength(2);
    expect(shown[1]!.message).toContain("over 8 minutes");
    n.update({ stalled: null }); // the import ended
    expect(shown[1]!.dismissed).toBe(true);
  });

  it("offers Stop alone when the sidecar offered no extension", () => {
    const { n, shown } = noticeHarness();
    n.update({ stalled: stall(181, 0) });
    expect(shown[0]!.opts.action?.label).toBe(t("common.stop"));
    expect(shown[0]!.opts.secondaryAction).toBeUndefined();
  });
});

// File > Import with the real websocket client: the question appears, Wait
// sends `wait` for this import and takes it down, it comes back when the
// import is still quiet, and Stop cancels this import, adds nothing and
// remembers the file for a one-click retry.
/** main.ts's wiring (wireImportStallNotice), with a recording toast. */
function wired(store: DocumentStore) {
  const shown: { message: string; opts: ToastOptions; dismissed: boolean }[] = [];
  wireImportStallNotice(store, (message, opts) => {
    const rec = { message, opts, dismissed: false };
    shown.push(rec);
    return () => { rec.dismissed = true; };
  });
  return shown;
}

describe("a stalled import, from File > Import", () => {
  const path = "/tmp/bracket.stl";
  let reported: string[];

  beforeEach(() => {
    reported = [];
    FakeSocket.made = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    (globalThis as unknown as Record<string, unknown>).window = {
      __TAURI_INTERNALS__: {},
      addEventListener() {},
      removeEventListener() {},
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
      clearTimeout: (h: number) => clearTimeout(h),
    };
    vi.doMock("@tauri-apps/plugin-dialog", () => ({
      open: async () => path,
      message: async (m: string) => void reported.push(m),
    }));
  });

  afterEach(() => {
    vi.doUnmock("@tauri-apps/plugin-dialog");
    vi.resetModules();
    vi.unstubAllGlobals();
    delete (globalThis as unknown as Record<string, unknown>).window;
  });

  it("asks, waits for this import, asks again, and Stop leaves nothing behind", async () => {
    const { g, sock } = connected();
    const store = new DocumentStore(g, { parameters: {}, features: [] });
    const shown = wired(store);
    const { importModel, cancelledImportPath } = await import("../io/files");
    const running = importModel(store, g);
    await vi.waitFor(() => expect(sock.sent.some((m) => m.op === "import")).toBe(true));
    const imp = sock.sent.find((m) => m.op === "import")!;
    const id = imp.id as string;
    const frame = (o: object) => sock.frame({ id, status: "importing", phase: 3, label: "Checking the result", attempt: 0, pct: 89, ...o });

    frame({});
    expect(shown).toHaveLength(0);
    frame({ stalled: 185, wait: 300, name: "bracket.stl" });
    expect(shown).toHaveLength(1);
    expect(shown[0]!.message).toContain("bracket.stl");
    expect(shown[0]!.opts.action?.label).toBe("Wait 5 more minutes");

    // Wait: the sidecar is asked for THIS import, and the question comes down
    shown[0]!.opts.action!.onClick();
    const w = sock.sent.at(-1)!;
    expect(w).toMatchObject({ op: "wait", target: id });
    expect(shown[0]!.dismissed).toBe(true);
    sock.frame({ id: w.id, ok: true, result: { waiting: true, seconds: 300 } });
    frame({}); // inside the extension
    expect(shown).toHaveLength(1);
    frame({ stalled: 490, wait: 300, name: "bracket.stl" }); // still quiet after it
    expect(shown).toHaveLength(2);

    // Stop: the busy op's cancel, for this import
    shown[1]!.opts.secondaryAction!.onClick();
    await vi.waitFor(() => expect(sock.sent.some((m) => m.op === "cancel")).toBe(true));
    const c = sock.sent.find((m) => m.op === "cancel")!;
    expect(c.target).toBe(id);
    sock.frame({ id: c.id, ok: true, result: { cancelled: true } });
    sock.frame({ id, ok: false, cancelled: true, error: { message: "cancelled", code: "cancelled" } });
    await running;

    expect(store.document.features, "a stopped import added a feature").toEqual([]);
    expect(store.busyState.active).toBe(false);
    expect(shown[1]!.dismissed).toBe(true);
    expect(cancelledImportPath()).toBe(path); // one click to import it again
    expect(reported).toEqual([]); // the user stopped it; nothing to report
  });
  // Review finding (2026-11-22): Wait and Stop acted on whatever op was busy
  // now. A rebuild started during the import (id null) or a second import
  // queued behind it took the busy state over, so Wait sent nothing or named
  // the wrong request, Stop cancelled the wrong one, and the stalled import,
  // which the sidecar no longer reaps while the app listens, could not be
  // stopped from the app at all.
  it("Wait and Stop reach the stalled import when the user edits during it", async () => {
    const { g, sock } = connected();
    const store = new DocumentStore(g, { parameters: {}, features: [] });
    const shown = wired(store);
    const { importModel } = await import("../io/files");
    void importModel(store, g);
    await vi.waitFor(() => expect(sock.sent.some((m) => m.op === "import")).toBe(true));
    const id = sock.sent.find((m) => m.op === "import")!.id as string;
    void store.rebuildNow();
    await vi.waitFor(() => expect(sock.sent.some((m) => m.op === "rebuild")).toBe(true));
    const frame = (o: object) => sock.frame({ id, status: "importing", phase: 0, label: "Reading file", attempt: 0, pct: 30, ...o });
    frame({ stalled: 200, wait: 300, name: "bracket.stl" });
    expect(shown).toHaveLength(1);
    shown[0]!.opts.action!.onClick();
    expect(sock.sent.filter((m) => m.op === "wait").map((m) => m.target)).toEqual([id]);
    frame({ stalled: 260, wait: 300, name: "bracket.stl" }); // still quiet: asked again
    expect(shown).toHaveLength(2);
    shown[1]!.opts.secondaryAction!.onClick();
    expect(sock.sent.filter((m) => m.op === "cancel").map((m) => m.target)).toEqual([id]);
  });

  it("Wait and Stop reach the stalled import, not a second one queued behind it", async () => {
    const { g, sock } = connected();
    const store = new DocumentStore(g, { parameters: {}, features: [] });
    const shown = wired(store);
    const { importModel } = await import("../io/files");
    void importModel(store, g);
    await vi.waitFor(() => expect(sock.sent.some((m) => m.op === "import")).toBe(true));
    const id = sock.sent.find((m) => m.op === "import")!.id as string;
    void importModel(store, g);
    await vi.waitFor(() => expect(sock.sent.filter((m) => m.op === "import").length).toBe(2));
    const second = sock.sent.filter((m) => m.op === "import")[1]!.id as string;
    expect(second).not.toBe(id);
    const frame = (o: object) => sock.frame({ id, status: "importing", phase: 0, label: "Reading file", attempt: 0, pct: 30, ...o });
    frame({ stalled: 200, wait: 300, name: "bracket.stl" });
    expect(shown).toHaveLength(1);
    shown[0]!.opts.action!.onClick();
    expect(sock.sent.filter((m) => m.op === "wait").map((m) => m.target)).toEqual([id]);
    frame({ stalled: 260, wait: 300, name: "bracket.stl" });
    shown[1]!.opts.secondaryAction!.onClick();
    expect(sock.sent.filter((m) => m.op === "cancel").map((m) => m.target)).toEqual([id]);
  });
});
