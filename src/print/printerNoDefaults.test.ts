// A fresh install has no printer, and must not talk to one.
//
// Every install used to be seeded with the developer's own printers
// (192.168.0.46 and .76) and activePrinterId() fell back to "u1", so the
// Browser probed and polled that LAN address every 30 s, showed a permanent
// red "offline" dot, and Send to Printer / Camera / the export's
// empty-toolhead probe all aimed at it.
//
// These tests observe the EFFECT at the only door to the printer: Tauri's
// invoke(). With an empty registry the one command allowed through is
// printers_list (a local file read in Rust); nothing that reaches a printer
// may be sent. The second block is the counter-check: a configured printer
// (Thomas's U1) is still found and still talked to.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DocumentStore } from "../document/store";
import type { GeometryBackend } from "../geometry/client";
import type { PrinterConfig } from "./printerClient";
import { FakeEl, installFakeDocument } from "../ui/fakeDom.testkit";

const U1: PrinterConfig = {
  id: "u1",
  name: "Snapmaker U1",
  host: "192.168.0.46",
  port: 7125,
  kind: "MoonrakerU1",
  webcam_port: 80,
};

let invoked: { cmd: string; args: unknown }[];
let toasts: string[];
let pickerOpened: number;
let registry: PrinterConfig[];
let listFailures: number; // printers_list calls that fail before it reads

function installHost() {
  invoked = [];
  toasts = [];
  pickerOpened = 0;
  listFailures = 0;
  const g = globalThis as unknown as Record<string, unknown>;
  // No jsdom in this project (see vitest.config.ts): stand up only what the
  // printer code reads. breadcrumbs.ts registers handlers whenever `window`
  // exists, so the stub carries those no-ops too.
  g.window = {
    __TAURI_INTERNALS__: {},
    addEventListener() {},
    removeEventListener() {},
    // looked up at call time, so vi.useFakeTimers() drives them too
    setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (h: ReturnType<typeof setTimeout>) => clearTimeout(h),
  };
  const ls = new Map<string, string>();
  g.localStorage = {
    getItem: (k: string) => ls.get(k) ?? null,
    setItem: (k: string, v: string) => void ls.set(k, v),
    removeItem: (k: string) => void ls.delete(k),
  };
  vi.doMock("@tauri-apps/api/core", () => ({
    invoke: async (cmd: string, args?: unknown) => {
      invoked.push({ cmd, args });
      if (cmd === "printers_list") {
        if (listFailures > 0) {
          listFailures--;
          throw { code: "Config", message: "printers.json: expected value at line 1 column 1" };
        }
        return registry;
      }
      if (cmd === "printer_probe") return { online: true, klippy_state: "ready", moonraker_version: "x" };
      if (cmd === "printer_filaments") return [];
      return undefined;
    },
  }));
  vi.doMock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
  vi.doMock("@tauri-apps/plugin-dialog", () => ({
    open: async () => {
      pickerOpened++;
      return null; // the user cancels the picker
    },
  }));
  vi.doMock("../ui/toast", () => ({ toast: (m: string) => void toasts.push(m) }));
}

function uninstallHost() {
  vi.doUnmock("@tauri-apps/api/core");
  vi.doUnmock("@tauri-apps/api/event");
  vi.doUnmock("@tauri-apps/plugin-dialog");
  vi.doUnmock("../ui/toast");
  vi.resetModules();
  vi.useRealTimers();
  const g = globalThis as unknown as Record<string, unknown>;
  delete g.window;
  delete g.localStorage;
}

/** Commands that would reach a printer (anything but the local registry read). */
const printerTraffic = () => invoked.filter((c) => c.cmd !== "printers_list");

const stubStore = () =>
  ({ fileName: "part.sindri", colorPalette: [], bodyColorsMap: () => ({}), buildState: {} }) as unknown as DocumentStore;

describe("no printer configured (a fresh install)", () => {
  beforeEach(() => {
    registry = [];
    installHost();
  });
  afterEach(uninstallHost);

  it("has no active printer, before or after the registry is read", async () => {
    const pc = await import("./printerClient");
    expect(pc.activePrinterId()).toBeNull();
    expect(await pc.resolveActivePrinterId()).toBeNull();
    expect(pc.activePrinterId()).toBeNull();
    // a stale selection from an old install does not resurrect a printer
    pc.setActivePrinterId("u1");
    expect(pc.activePrinterId()).toBeNull();
    expect(printerTraffic()).toEqual([]);
  });

  it("arms no probe and no poll for the Browser palette", async () => {
    vi.useFakeTimers();
    const pc = await import("./printerClient");
    const probes: boolean[] = [];
    let polls = 0;
    const id = await pc.armPassivePrinterChecks({
      onProbe: (online) => void probes.push(online),
      poll: () => void polls++,
      everyMs: 30_000,
    });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(id).toBeNull(); // the Browser hides the dot and sync button on null
    expect(probes).toEqual([]);
    expect(polls).toBe(0);
    expect(printerTraffic()).toEqual([]);
  });

  it("Send to Printer refuses with a message before the file picker opens", async () => {
    const { sendToPrinter } = await import("./printFlow");
    await sendToPrinter(stubStore(), {} as GeometryBackend);
    expect(toasts).toEqual(["No printer is set up yet."]);
    expect(pickerOpened).toBe(0);
    expect(printerTraffic()).toEqual([]);
  });

  it("the export's empty-toolhead probe is skipped silently", async () => {
    const { warnPrintAssignments } = await import("../io/files");
    const store = {
      colorPalette: [{ name: "Red", color: "#ff0000" }],
      bodyColorsMap: () => ({}),
      paletteIsDefault: () => true,
    } as unknown as DocumentStore;
    await warnPrintAssignments(store, []);
    expect(printerTraffic()).toEqual([]);
    expect(toasts).toEqual([]); // the user did not ask, so nothing to refuse
  });

  it("Camera refuses with a message and starts no camera", async () => {
    const { createPanels } = await import("../ui/panels");
    const panels = createPanels({
      store: { onDocChange: () => () => {}, onBuild: () => () => {} },
    } as unknown as Parameters<typeof createPanels>[0]);
    const pc = await import("./printerClient");
    // main.ts passes activePrinterId(), which is null here
    await panels.showCameraPanel(pc.activePrinterId());
    expect(toasts).toEqual(["No printer is set up yet."]);
    expect(printerTraffic()).toEqual([]);
  });

  it("every call that would reach a printer refuses on null without sending", async () => {
    const pc = await import("./printerClient");
    const refusal = { code: "Config", message: "No printer is set up yet." };
    await expect(pc.printerProbe(null)).rejects.toEqual(refusal);
    await expect(pc.printerFilaments(null)).rejects.toEqual(refusal);
    await expect(pc.printerStatus(null)).rejects.toEqual(refusal);
    await expect(pc.printerMonitorStart(null)).rejects.toEqual(refusal);
    await expect(pc.printerCameraStart(null)).rejects.toEqual(refusal);
    await expect(
      pc.printerUploadAndPrint(null, "/tmp/a.gcode", "a.gcode", [], { bedLevel: false, flowCalibrate: false, timeLapseCamera: false }),
    ).rejects.toEqual(refusal);
    await pc.printerMonitorStop(null);
    await pc.printerCameraStop(null);
    expect(printerTraffic()).toEqual([]);
  });
});

describe("a configured printer (an existing printers.json)", () => {
  beforeEach(() => {
    registry = [U1];
    installHost();
  });
  afterEach(uninstallHost);

  it("is found from the registry, and probed and polled", async () => {
    vi.useFakeTimers();
    const pc = await import("./printerClient");
    const probes: boolean[] = [];
    const polled: string[] = [];
    const id = await pc.armPassivePrinterChecks({
      onProbe: (online) => void probes.push(online),
      poll: (pid) => void polled.push(pid),
      everyMs: 30_000,
    });
    expect(id).toBe("u1");
    expect(pc.activePrinterId()).toBe("u1");
    expect(probes).toEqual([true]);
    expect(invoked.map((c) => c.cmd)).toEqual(["printers_list", "printer_probe"]);
    expect(invoked[1]!.args).toEqual({ id: "u1" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(polled).toEqual(["u1", "u1"]);
  });

  it("a null id resolves to it, so a click before the first registry read still works", async () => {
    const pc = await import("./printerClient");
    await pc.printerFilaments(null);
    expect(printerTraffic()).toEqual([{ cmd: "printer_filaments", args: { id: "u1" } }]);
  });

  it("a remembered selection that is no longer configured falls back to the first printer", async () => {
    const pc = await import("./printerClient");
    pc.setActivePrinterId("qidi-xplus4");
    expect(await pc.resolveActivePrinterId()).toBe("u1");
  });

  it("a failed registry read is not remembered: the next call reads it again", async () => {
    listFailures = 1; // e.g. the file was mid-save, or had a typo the user then fixed
    const pc = await import("./printerClient");
    expect(await pc.resolveActivePrinterId()).toBeNull();
    expect(await pc.resolveActivePrinterId()).toBe("u1");
    await pc.printerFilaments(null);
    expect(printerTraffic()).toEqual([{ cmd: "printer_filaments", args: { id: "u1" } }]);
  });

  it("Send to Printer goes on to the file picker", async () => {
    const { sendToPrinter } = await import("./printFlow");
    await sendToPrinter(stubStore(), {} as GeometryBackend);
    expect(pickerOpened).toBe(1);
    expect(toasts).toEqual([]);
  });
});

// The real Browser panel, rendered with one body so the Palette folder shows.
// The header is built from markup the element stub cannot parse, so the test
// reads the raw markup each element was given: the connection dot and the
// sync button are either emitted or not. Returns every markup string the
// panel holds, so "never shown" covers every render, not just the last.
async function renderBrowserPalette(minutes: number) {
  installFakeDocument();
  const { BrowserTree } = await import("../ui/browserTree");
  const store = {
    onDocChange: () => () => {},
    onBuild: () => () => {},
    document: { features: [] },
    buildState: { errorFeatureId: null, result: { mesh: { positions: [0, 0, 0] }, bodies: [{ id: "body1", name: "Body1" }] } },
    bodyName: () => null,
    bodyColorSlot: () => null,
    colorPalette: [],
    canvases: [],
  } as unknown as DocumentStore;
  const root = new FakeEl("div");
  const tree = new BrowserTree(root as unknown as HTMLElement, store);
  const seen: string[] = [];
  const collect = (el: FakeEl) => {
    if (el.markup) seen.push(el.markup);
    el.children.forEach(collect);
  };
  tree.select(null); // first render: reaches the Palette, arms the checks
  collect(root);
  await vi.advanceTimersByTimeAsync(minutes * 60_000);
  collect(root);
  return seen.join("\n");
}

describe("the Browser palette header", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    uninstallHost();
    delete (globalThis as unknown as Record<string, unknown>).document;
  });

  it("with no printer, shows no connection dot or sync button and sends nothing", async () => {
    registry = [];
    installHost();
    const markup = await renderBrowserPalette(5);
    expect(markup).toContain("browser.folder.palette"); // the header was rendered
    expect(markup).not.toContain("pal-dot");
    expect(markup).not.toContain("pal-sync");
    expect(printerTraffic()).toEqual([]);
  });

  it("with a configured printer, shows them and talks to it", async () => {
    registry = [U1];
    installHost();
    const markup = await renderBrowserPalette(1);
    expect(markup).toContain("pal-dot");
    expect(markup).toContain("pal-sync");
    expect(printerTraffic()[0]).toEqual({ cmd: "printer_probe", args: { id: "u1" } });
  });
});

describe("toolheadName", () => {
  it("names a toolhead by what is loaded, else by number", async () => {
    const { toolheadName } = await import("./printerClient");
    expect(toolheadName({ index: 0, vendor: "Snapmaker", material: "PLA" })).toBe("Snapmaker PLA");
    expect(toolheadName({ index: 1, vendor: "", material: "PETG" })).toBe("PETG");
    expect(toolheadName({ index: 2, vendor: " ", material: "" })).toBe("Toolhead 3");
  });
});
