// Print-pipeline flows wired to ribbon actions:
//   openInOrca   — export a colored project 3MF to staging, open it in OrcaSlicer
//                  (Stage D.v1). The user slices + Upload&Prints from Orca, whose
//                  U1 preset already carries the printer host.
//   sendToPrinter — pick a sliced .gcode, map its filaments to the U1's loaded
//                  toolheads, upload + start, and monitor progress (Stage D direct
//                  send). In-app slicing (model→gcode) is a later round.

import { invoke } from "@tauri-apps/api/core";
import type { DocumentStore } from "../document/store";
import type { GeometryBackend } from "../geometry/client";
import { exportPrintProject } from "../io/files";
import { toast } from "../ui/toast";
import { t } from "../i18n";
import { filamentMappingDialog, type LogicalSlot } from "./printDialog";
import {
  asPrinterError,
  onPrinterOffline,
  onPrinterStatus,
  printerFilaments,
  printerMonitorStart,
  printerUploadAndPrint,
  resolveActivePrinterId,
  type ToolheadFilament,
} from "./printerClient";

const isTauri = () => "__TAURI_INTERNALS__" in window;

/** Stage D.v1: colored project 3MF → staging → OrcaSlicer GUI. */
export async function openInOrca(store: DocumentStore, geometry: GeometryBackend) {
  if (!isTauri()) return;
  const stem = store.fileName.replace(/\.sindri$/i, "") || "part";
  let stagingPath: string;
  try {
    stagingPath = await invoke<string>("print_staging_path", { name: stem, ext: "3mf" });
  } catch (e) {
    toast(t("print.error.prepareExport", { reason: String(e) }), { kind: "error" });
    return;
  }
  // Flatten the user's active OrcaSlicer machine preset so the project OPENS on
  // the U1 (with its print host), not on "-". Non-fatal: without it the export
  // still carries the colors, but Orca won't bind the printer preset.
  let settings: Record<string, unknown> | undefined;
  try {
    const bound = await invoke<{ settings: Record<string, unknown>; notes: string[] }>("slicer_project_settings", {
      filamentCount: store.colorPalette.length,
    });
    settings = bound.settings;
    // The printer bound but a process or filament did not: Orca would open
    // with a blank one, so say which and why rather than let it look normal.
    if (bound.notes.length) toast(t("print.presetPartial", { reason: bound.notes.join("; ") }), { kind: "warning" });
  } catch (e) {
    // Loud, not console-only: the fallback is exactly the state where Orca
    // invents a throwaway printer named after the file, and a user who cannot
    // see why will hunt through Orca's preset menus for the cause.
    console.warn("slicer_project_settings failed — falling back to minimal settings:", e);
    toast(t("print.error.presetRead", { reason: String(e) }), { kind: "warning" });
  }
  const written = await exportPrintProject(store, geometry, { path: stagingPath, ...(settings !== undefined ? { settings } : {}) });
  if (!written) return; // exportPrintProject already surfaced any error
  try {
    await invoke("slicer_open", { path: written });
    toast(settings ? t("print.openedWithPreset") : t("print.openedNoPreset"));
  } catch (e) {
    toast(t("print.error.launch", { reason: String(e) }), { kind: "error" });
  }
}

/** the palette slots this document actually prints (logical gcode tools). */
function usedSlots(store: DocumentStore): LogicalSlot[] {
  const palette = store.colorPalette as { name: string; color: string; material?: string }[];
  const used = new Set<number>();
  for (const v of Object.values(store.bodyColorsMap())) used.add(v);
  if (store.buildState.result?.bodies?.length) used.add(0); // unassigned → extruder 1
  if (!used.size) used.add(0);
  return [...used]
    .sort((a, b) => a - b)
    .map((i) => {
      const mat = palette[i]?.material;
      return {
        index: i,
        name: palette[i]?.name ?? t("print.filamentN", { n: i + 1 }),
        color: palette[i]?.color ?? "#808080",
        ...(mat !== undefined ? { material: mat } : {}),
      };
    });
}

let statusUnlisten: (() => void) | null = null;

/** Stage D direct send: pick a sliced .gcode, map filaments, upload + start. */
export async function sendToPrinter(store: DocumentStore, _geometry: GeometryBackend) {
  if (!isTauri()) return;
  // Refuse before the file picker: with no printer set up there is nowhere
  // to send, and the picker would only waste the user's time.
  const id = await resolveActivePrinterId();
  if (!id) {
    toast(t("print.error.noPrinter"), { kind: "error" });
    return;
  }

  // pick the sliced gcode (from Orca) — the native dialog is the trust boundary.
  const { open } = await import("@tauri-apps/plugin-dialog");
  const picked = await open({ filters: [{ name: "G-code", extensions: ["gcode"] }] });
  if (!picked || typeof picked !== "string") return;

  let toolheads: ToolheadFilament[];
  try {
    toolheads = await printerFilaments(id);
  } catch (e) {
    const pe = asPrinterError(e);
    toast(pe ? t("print.error.unreachableReason", { reason: pe.message }) : t("print.error.generic", { reason: String(e) }), { kind: "error" });
    return;
  }

  const mapping = await filamentMappingDialog(usedSlots(store), toolheads);
  if (!mapping) return;

  const remoteName = picked.split(/[\\/]/).pop() || "part.gcode";
  try {
    await printerUploadAndPrint(id, picked, remoteName, mapping.mapTable, mapping.opts);
  } catch (e) {
    const pe = asPrinterError(e);
    if (pe?.code === "Busy") toast(t("print.error.busy"), { kind: "error" });
    else if (pe?.code === "NozzleMismatch") toast(t("print.error.nozzleMismatch", { reason: pe.message }), { kind: "error" });
    else if (pe?.code === "Unreachable") toast(t("print.error.unreachable"), { kind: "error" });
    else toast(pe ? t("print.error.rejected", { reason: pe.message }) : t("print.error.sendFailed", { reason: String(e) }), { kind: "error" });
    return;
  }

  toast(t("print.sent", { name: remoteName }), { kind: "info" });
  void startMonitoring(id);
}

/** subscribe to Rust status frames → status line + terminal toast. Idempotent. */
async function startMonitoring(id: string) {
  const { setPrinterStatusText } = await import("./printStatusLine");
  statusUnlisten?.();
  const offStatus = await onPrinterStatus((s) => {
    if (s.id !== id) return;
    if (s.state === "printing" || s.state === "paused") {
      const params = { name: s.filename, pct: Math.round(s.progress * 100) };
      setPrinterStatusText(s.state === "paused" ? t("print.status.paused", params) : t("print.status.printing", params));
    } else {
      setPrinterStatusText(null);
      if (s.state === "complete") toast(t("print.complete", { name: s.filename }), { kind: "info" });
      else if (s.state === "error") toast(t("print.errorOn", { name: s.filename }), { kind: "error" });
      cleanup();
    }
  });
  const offOffline = await onPrinterOffline((oid) => {
    if (oid !== id) return;
    setPrinterStatusText(null);
    toast(t("print.error.connectionLost"), { kind: "error" });
    cleanup();
  });
  const cleanup = () => {
    offStatus();
    offOffline();
    statusUnlisten = null;
  };
  statusUnlisten = cleanup;
  await printerMonitorStart(id);
}
