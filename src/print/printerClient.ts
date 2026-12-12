// Typed wrappers over the Rust printer/slicer commands (see src-tauri/src/
// printer.rs, slicer.rs). The webview addresses printers by id only — Rust owns
// the host registry, so this module never sees a LAN URL.

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { t } from "../i18n";

export type PrinterKind = "MoonrakerU1" | "Moonraker";

export interface PrinterConfig {
  id: string;
  name: string;
  host: string;
  port: number;
  kind: PrinterKind;
  webcam_port: number;
}

export interface ToolheadFilament {
  index: number;
  vendor: string;
  material: string;
  sub_type: string;
  color: string; // "#RRGGBB"
  present: boolean;
}

export interface PrintStatus {
  state: string; // printing | paused | complete | standby | error | ...
  filename: string;
  progress: number; // 0..1
  print_duration: number;
  total_duration: number;
}

export interface ProbeInfo {
  online: boolean;
  klippy_state: string;
  moonraker_version: string;
}

export interface StartOpts {
  bedLevel: boolean;
  flowCalibrate: boolean;
  timeLapseCamera: boolean;
}

// The Rust side returns Err({code, message}); surface both so callers can toast.
export interface PrinterError {
  code: "Unreachable" | "Busy" | "NozzleMismatch" | "Rejected" | "Protocol" | "Config";
  message: string;
}

export function printersList(): Promise<PrinterConfig[]> {
  return invoke("printers_list");
}
export function printersUpsert(cfg: PrinterConfig): Promise<void> {
  return invoke("printers_upsert", { cfg });
}
export function printersRemove(id: string): Promise<void> {
  return invoke("printers_remove", { id });
}
// Every call that reaches a printer goes through `need`. A null id is what
// activePrinterId() answers when nothing is configured (or the registry has
// not been read yet): read the registry once, and when it is still empty,
// refuse with a PrinterError BEFORE any command is sent. That is what keeps a
// fresh install from talking to the LAN at all.
async function need(id: string | null): Promise<string> {
  const real = id ?? (await resolveActivePrinterId());
  if (!real) throw noPrinterError();
  return real;
}

export async function printerProbe(id: string | null): Promise<ProbeInfo> {
  return invoke("printer_probe", { id: await need(id) });
}
export async function printerFilaments(id: string | null): Promise<ToolheadFilament[]> {
  return invoke("printer_filaments", { id: await need(id) });
}
export async function printerStatus(id: string | null): Promise<PrintStatus> {
  return invoke("printer_status", { id: await need(id) });
}
/** map_table = [logical extruder (gcode Tn), physical toolhead] pairs. */
export async function printerUploadAndPrint(
  id: string | null,
  gcodePath: string,
  remoteName: string,
  mapTable: [number, number][],
  opts: StartOpts,
): Promise<void> {
  return invoke("printer_upload_and_print", { id: await need(id), gcodePath, remoteName, mapTable, opts });
}
export async function printerMonitorStart(id: string | null): Promise<void> {
  return invoke("printer_monitor_start", { id: await need(id) });
}
export async function printerMonitorStop(id: string | null): Promise<void> {
  if (!id) return; // nothing was started for "no printer"
  return invoke("printer_monitor_stop", { id });
}

/** live status frames pushed by the Rust monitor (2 s cadence while printing). */
export function onPrinterStatus(fn: (e: PrintStatus & { id: string }) => void): Promise<UnlistenFn> {
  return listen<PrintStatus & { id: string }>("printer:status", (ev) => fn(ev.payload));
}
export function onPrinterOffline(fn: (id: string) => void): Promise<UnlistenFn> {
  return listen<string>("printer:offline", (ev) => fn(ev.payload));
}

// --- camera (snapshot polling → data-URL frames; panel-driven lifecycle) ------

export async function printerCameraStart(id: string | null): Promise<void> {
  return invoke("printer_camera_start", { id: await need(id) });
}
export async function printerCameraStop(id: string | null): Promise<void> {
  if (!id) return;
  return invoke("printer_camera_stop", { id });
}
/** JPEG frames as data: URLs, ~1 fps while a camera panel is open. */
export function onPrinterCameraFrame(fn: (e: { id: string; data_url: string }) => void): Promise<UnlistenFn> {
  return listen<{ id: string; data_url: string }>("printer:camera-frame", (ev) => fn(ev.payload));
}
export function onPrinterCameraOffline(fn: (id: string) => void): Promise<UnlistenFn> {
  return listen<string>("printer:camera-offline", (ev) => fn(ev.payload));
}

// --- active-printer selection -------------------------------------------------
//
// The registry (Rust, printers.json) says WHICH printers exist; localStorage
// only remembers which of them the user picked. A fresh install has an empty
// registry, so the answer is null and the printer UI stays out of the way.
// There used to be a hard "u1" fallback here, which pointed every install at
// the developer's own printer.

const ACTIVE_KEY = "sindri.activePrinter";
const isTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

let registry: PrinterConfig[] | null = null; // null = not read yet
let registryRead: Promise<PrinterConfig[]> | null = null;

/** Read the printer registry once per session (a local file read in Rust, no
 *  network). Outside the desktop app, or when the read fails, there are no
 *  printers. A failed read is NOT remembered: the next call reads the file
 *  again, so a printers.json that was mid-save or had a typo the user then
 *  fixed is picked up without a restart. */
export function loadPrinters(): Promise<PrinterConfig[]> {
  registryRead ??= (async () => {
    if (!isTauri()) return (registry = []);
    try {
      registry = await printersList();
    } catch (e) {
      console.warn("printers_list failed; treating as no printer configured:", e);
      registry = [];
      registryRead = null;
    }
    return registry;
  })();
  return registryRead;
}

/** The configured printer the user works with, or null when none is set up.
 *  Synchronous: answers from the registry as last read (null before the first
 *  read). Calls that take an id treat null as "read the registry, then
 *  decide", so a click that lands before the first read still finds a printer. */
export function activePrinterId(): string | null {
  const list = registry ?? [];
  const stored = localStorage.getItem(ACTIVE_KEY);
  if (stored && list.some((p) => p.id === stored)) return stored;
  return list[0]?.id ?? null;
}

/** activePrinterId() after the registry has been read. */
export async function resolveActivePrinterId(): Promise<string | null> {
  await loadPrinters();
  return activePrinterId();
}

export function setActivePrinterId(id: string) {
  localStorage.setItem(ACTIVE_KEY, id);
}

/** The refusal every printer call gives when no printer is set up. */
export function noPrinterError(): PrinterError {
  return { code: "Config", message: t("print.error.noPrinter") };
}

/** The Browser palette's passive checks: one probe to light the connection
 *  dot, then `poll(id)` every `everyMs`. Only for a configured printer: with
 *  none, this resolves to null having sent nothing and armed no timer. The
 *  timer is never torn down (the Browser lives as long as the app). */
export async function armPassivePrinterChecks(opts: {
  onProbe: (online: boolean) => void;
  poll: (id: string) => void;
  everyMs: number;
}): Promise<string | null> {
  const id = await resolveActivePrinterId();
  if (!id) return null;
  try {
    opts.onProbe((await printerProbe(id)).online);
  } catch {
    opts.onProbe(false); // passive: no toast
  }
  setInterval(() => opts.poll(id), opts.everyMs);
  return id;
}

/** A toolhead's display name: what is loaded in it, else "Toolhead N". The
 *  one place this is spelled, so the palette sync, its staleness check and
 *  the Send to Printer mapping all agree (and all go through t()). */
export function toolheadName(f: Pick<ToolheadFilament, "index" | "vendor" | "material">): string {
  return `${f.vendor} ${f.material}`.trim() || t("print.mapping.toolheadN", { n: f.index + 1 });
}

/** Test seam: forget the registry so the next call reads it again. */
export function resetPrinterRegistryForTests() {
  registry = null;
  registryRead = null;
}

/** true when Err looks like a PrinterError (shape from the Rust command). */
export function asPrinterError(e: unknown): PrinterError | null {
  if (e && typeof e === "object" && "code" in e && "message" in e) return e as PrinterError;
  return null;
}
