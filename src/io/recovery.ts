// Crash-recovery autosave. Rust owns the snapshot files (app_data_dir/recovery,
// atomic writes via the recovery_* commands) — deliberately OUTSIDE the
// webview's tightened fs scope. The frontend just decides WHEN to snapshot:
// 30 s after the last change (debounced), at most 2 min behind, and only while
// the document is dirty. A successful manual save clears the slot, so a
// recovery prompt on launch ≈ "the app died with unsaved work".

import type { DocumentStore } from "../document/store";
import { toast } from "../ui/toast";
import { t } from "../i18n";
import { fmtCount } from "../ui/units";

const IDLE_MS = 30_000; // quiet period after the last edit
const MAX_MS = 120_000; // never lag a busy session by more than this

const isTauri = () => "__TAURI_INTERNALS__" in window;

/** slot name for a document path (sanitized server-side too) */
export function slotFor(path: string | null): string {
  if (!path) return "untitled";
  const base = (path.split(/[\\/]/).pop() ?? "doc").replace(/\.[^.]+$/, "");
  // tiny stable hash so same-named files in different dirs get distinct slots
  let h = 5381;
  for (let i = 0; i < path.length; i++) h = ((h << 5) + h + path.charCodeAt(i)) >>> 0;
  return `${base}_${h.toString(36)}`;
}

interface Envelope {
  source: string | null; // where the document was last saved (null = untitled)
  savedAt: number;
  doc: unknown; // the full store.toObject() payload
}

/** Slots this session's autosave wrote, and the write under way, if any. */
const written = new Set<string>();
let writeUnderWay: Promise<unknown> = Promise.resolve();

export function installAutosave(store: DocumentStore) {
  if (!isTauri()) return;
  let idleTimer: number | null = null;
  let oldestEdit: number | null = null;
  let writing = false;
  let failCount = 0; // consecutive autosave failures; warn once at 3, reset on success
  let warned = false;

  const write = async () => {
    if (idleTimer != null) window.clearTimeout(idleTimer);
    idleTimer = null;
    oldestEdit = null;
    if (!store.dirty || writing) return;
    writing = true;
    try {
      // ONE compact stringify of the whole envelope (was: pretty-print →
      // parse → re-stringify, three passes over a possibly multi-MB doc) —
      // and synchronously BEFORE any await, so the snapshot can't see a
      // half-applied edit that lands while we're suspended.
      const env: Envelope = {
        source: store.filePath,
        savedAt: Date.now(),
        doc: store.toObject(),
      };
      const json = JSON.stringify(env);
      const { invoke } = await import("@tauri-apps/api/core");
      written.add(slotFor(env.source));
      const landed = invoke("recovery_write", { slot: slotFor(env.source), json });
      writeUnderWay = landed.catch(() => {});
      await landed;
      failCount = 0;
      warned = false;
    } catch (e) {
      console.warn("autosave failed:", e);
      failCount++;
      if (failCount >= 3 && !warned) {
        warned = true;
        toast(t("recovery.autosaveFailing"), {
          kind: "error",
          timeout: 8000,
        });
      }
    } finally {
      writing = false;
    }
  };

  const schedule = () => {
    if (!store.dirty) return;
    const now = Date.now();
    if (oldestEdit == null) oldestEdit = now;
    if (idleTimer != null) window.clearTimeout(idleTimer);
    // debounce on idle, but a busy session still snapshots every MAX_MS
    const wait = Math.min(IDLE_MS, Math.max(0, oldestEdit + MAX_MS - now));
    idleTimer = window.setTimeout(() => void write(), wait);
  };

  store.onDocChange(schedule);
  store.onMeta(schedule);
}

/** Drop the recovery snapshots for a just-saved document (called after a
 *  successful save — the on-disk file is now the truth). */
export async function clearRecovery(path: string | null) {
  if (!isTauri()) return;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("recovery_clear", { slot: slotFor(path) });
    await invoke("recovery_clear", { slot: "untitled" });
  } catch {
    /* best-effort */
  }
}

/** Drop the snapshot the autosave kept under the path a document had BEFORE a
 *  Save As: its work is in the new file now. Only one this session wrote. A
 *  snapshot left by a crash that the user kept for later (Esc at the prompt)
 *  holds work that is in neither file, so it stays. */
export async function clearMovedRecovery(from: string | null) {
  const slot = slotFor(from);
  if (!isTauri() || !written.has(slot)) return;
  await writeUnderWay; // or it would land after the clear
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("recovery_clear", { slot });
    written.delete(slot);
  } catch {
    /* best-effort */
  }
}

/** How old the snapshot is, in whole minutes, written the way the active locale
 *  writes a number — the value for the "~{age} min old" line. At least 1: a
 *  snapshot that is seconds old is still "a minute", not "0 min".
 *
 *  The unit word stays in the catalogue rather than being glued on here, so a
 *  translation can put it wherever its grammar wants it. Exported so the line
 *  can be tested without a Tauri command behind it. */
export function recoveryAge(savedAt: number, now: number = Date.now()): string {
  return fmtCount(Math.max(1, Math.round((now - savedAt) / 60000)));
}

/** On launch: if any snapshot exists, offer to restore the newest one. */
export async function checkRecovery(store: DocumentStore) {
  if (!isTauri()) return;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const slots = await invoke<[string, number][]>("recovery_list");
    if (!slots.length) return;
    const first = slots[0];
    if (!first) return;
    const [slot, mtime] = first;
    const raw = await invoke<string | null>("recovery_read", { slot });
    if (!raw) return;
    const env = JSON.parse(raw) as Envelope;
    const age = recoveryAge(env.savedAt || mtime);
    const from = env.source ? env.source.split(/[\\/]/).pop() ?? env.source : t("recovery.unsavedDocument");
    const { choose } = await import("../ui/choice");
    const pick = await choose<"recover" | "discard">(
      t("recovery.prompt", { from, age }),
      [
        { value: "recover", label: t("recovery.recover"), hint: t("recovery.recoverHint") },
        { value: "discard", label: t("common.discard"), hint: t("recovery.discardHint") },
      ],
    );
    if (pick === "recover") {
      store.load(JSON.stringify(env.doc));
      toast(t("recovery.recovered"), { kind: "info", timeout: 8000 });
      // The recovered document is untitled, so its autosave, Save and Discard
      // all look in "untitled" and would never clear the slot it came from:
      // the next launch offered the same work again. Move the snapshot there,
      // writing before clearing so a second crash still finds it.
      if (slot !== "untitled") {
        try {
          await invoke("recovery_write", { slot: "untitled", json: raw });
          await invoke("recovery_clear", { slot });
        } catch (e) {
          console.warn("recovery slot hand-over failed:", e);
        }
      }
    } else if (pick === "discard") {
      await invoke("recovery_clear", { slot });
    }
    // pick === null (Esc): keep the snapshot for next launch, load nothing
  } catch (e) {
    console.warn("recovery check failed:", e);
  }
}
