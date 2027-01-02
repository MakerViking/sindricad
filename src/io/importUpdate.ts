// "Update import from source" (strategy 2026-11-22 item 5): rebuild an import
// with the current importer, from the copy of the file the document carries
// (or from its path when it carries none), and show what that does to every
// later feature BEFORE anything changes.
//
// Why it is never automatic: an update swaps the geometry every later feature
// was built on. A chamfer whose edge moved can still resolve, onto a different
// edge, with no error at all; only the numbers say so. So the sidecar builds
// the document twice (`compareImport`), the user reads the rows, and only then
// is the feature replaced, as ONE undo step. The old geometry blob is never
// deleted from the local store, so Undo restores the old import exactly.
//
// A document with imports the current importer would read differently is
// OFFERED the update once per open (offerImportUpdates), never re-imported
// behind the user's back. Which imports those are is decided per format
// (outdatedImports): an importer fix for one format is not news for the rest.
//
// The comparison also says WHERE the model sits (its box and centre of mass,
// placeDetails). Without that an update that only moves the parts, which is
// what honouring a 3MF's plate positions does to an old import, read "stays
// the same" in the one dialog the user reads before pressing Update.

import type { DocumentStore } from "../document/store";
import type { GeometryBackend } from "../geometry/client";
import type { CadDocument, Feature, ImportCompareRow, ImportFormat } from "../types";
import { featureErrorText } from "../geometry/featureErrorText";
import { FEATURE_META } from "../ui/featureMeta";
import { localeTag, t } from "../i18n";
import { fieldText, fmtCount, fmtLength, getUnit } from "../ui/units";
import { IMPORT_RESULT_KEYS, MESH_IMPORT_FORMATS, importProvenance, importResultFields } from "./files";
import { IMPORTER_CHANGED_AT, IMPORTER_VERSION } from "./importerVersion";

type ImportFeature = Extract<Feature, { type: "import" }>;

export type UpdateOutcome =
  | "applied" | "kept" | "current" | "missing" | "failed" | "cancelled" | "unavailable" | "gone";

/** What the update asks and tells. Injected so the flow is testable without a
 *  DOM; `defaultUi()` is the app's. */
export interface UpdateUi {
  /** Show the rows (and any `lines` about the source) and ask to apply. */
  confirm(rows: ImportCompareRow[], ctx: { title: string; lines: string[]; labels: Map<string, string> }): Promise<boolean>;
  /** A failure the user must read (a dialog). */
  report(message: string): Promise<void>;
  /** An outcome worth a toast. */
  note(message: string): void;
}

const PROVENANCE_KEYS: ReadonlySet<string> = new Set(["sourceHash", "importerVersion", "sourceEmbedded"]);

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The importer version from which import `f` is as good as current: the
 *  last one that changed what a file of its format imports as.
 *
 *  One exception, by what the feature itself records. Until version 3 the
 *  reader refused an STL whose extension was not lower case (PART.STL), and
 *  the import landed as a read-only reference scan. Such a scan, and only
 *  that, is worth re-reading with version 3. */
function changedAt(f: ImportFeature): number {
  const at = IMPORTER_CHANGED_AT[f.format] ?? IMPORTER_VERSION;
  if (at < 3 && f.format === "stl" && f.meshOnly === true && typeof f.source === "string") {
    const ext = /\.([^./\\]+)$/.exec(f.source)?.[1] ?? "";
    if (ext !== ext.toLowerCase()) return 3;
  }
  return at;
}

/** Every import in `doc` that the current importer would read differently
 *  (made before the version that last changed its format, or before importers
 *  were recorded) and that an update CAN run on: a mesh format, with a copy
 *  embedded or a path to read. A STEP or BREP is exact already and is never
 *  offered. "Update Import from Source" in the Timeline menu stays available
 *  for every import; this only decides who is TOLD. */
export function outdatedImports(doc: CadDocument): ImportFeature[] {
  return (doc.features ?? []).filter((f): f is ImportFeature => {
    if (f.type !== "import" || !MESH_IMPORT_FORMATS.has(f.format)) return false;
    if ((f.importerVersion ?? 0) >= changedAt(f)) return false;
    const embedded = f.sourceEmbedded === true && typeof f.sourceHash === "string";
    return embedded || (typeof f.source === "string" && f.source.length > 0);
  });
}

/** What the timeline would call feature `id`: its own name, else its type and
 *  place, "Chamfer 4". */
export function featureLabel(features: readonly Feature[], id: string): string {
  const i = features.findIndex((f) => f.id === id);
  const f = features[i];
  if (!f) return id;
  const own = (f as { name?: unknown }).name;
  if (typeof own === "string" && own.trim() && f.type !== "import") return own.trim();
  const kind = FEATURE_META[f.type]?.label ?? f.type;
  return f.type === "import" && typeof own === "string" && own.trim() ? `${kind} ${own.trim()}` : `${kind} ${i + 1}`;
}

/** Below this (mm) a move or a size change is not worth a phrase: under the
 *  last decimal a length is shown to in any unit. */
const PLACE_SHOWN = 0.0005;

/** What moved between two states of a comparison row, in words: the model's
 *  box moved ("position moved by 141.421 mm"), changed size ("size 1 × 1 × 1
 *  → 25.4 × 25.4 × 25.4 mm"), or neither while its centre of mass did (a part
 *  mirrored or turned about its own middle). Empty when both are where they
 *  were, or when the sidecar sent no position. */
function placeDetails(a: ImportCompareRow["before"], b: ImportCompareRow["before"]): string[] {
  const parts: string[] = [];
  const dist = (p: readonly number[], q: readonly number[]) => Math.hypot(...p.map((v, i) => v - q[i]!));
  if (a.box && b.box) {
    const mid = (x: readonly number[]) => [0, 1, 2].map((i) => (x[i]! + x[i + 3]!) / 2);
    const ext = (x: readonly number[]) => [0, 1, 2].map((i) => x[i + 3]! - x[i]!);
    const moved = dist(mid(a.box), mid(b.box));
    if (moved >= PLACE_SHOWN) parts.push(t("file.importUpdate.detail.moved", { distance: fmtLength(moved) }));
    const ea = ext(a.box), eb = ext(b.box);
    if (ea.some((v, i) => Math.abs(v - eb[i]!) >= PLACE_SHOWN)) {
      const size = (e: number[]) => e.map((v) => fieldText(v)).join(" × ");
      parts.push(t("file.importUpdate.detail.size", { from: size(ea), to: size(eb), unit: getUnit() }));
    }
  }
  if (!parts.length && a.centre && b.centre) {
    const moved = dist(a.centre, b.centre);
    if (moved >= PLACE_SHOWN) parts.push(t("file.importUpdate.detail.centre", { distance: fmtLength(moved) }));
  }
  return parts;
}

/** One comparison row in words: "Chamfer 4: changes faces 12 → 10, volume 99 → 98.5 mm³". */
export function describeCompareRow(row: ImportCompareRow, label: string, features?: readonly Feature[]): string {
  const verdict = t(`file.importUpdate.verdict.${row.verdict}`);
  const parts: string[] = [];
  if (row.verdict !== "same") {
    const a = row.before, b = row.after;
    const vol = (v: number) => new Intl.NumberFormat(localeTag(), { maximumFractionDigits: 1 }).format(v);
    if (a.bodies !== b.bodies) parts.push(t("file.importUpdate.detail.bodies", { from: fmtCount(a.bodies), to: fmtCount(b.bodies) }));
    if (a.faces !== b.faces) parts.push(t("file.importUpdate.detail.faces", { from: fmtCount(a.faces), to: fmtCount(b.faces) }));
    if (vol(a.volume) !== vol(b.volume)) parts.push(t("file.importUpdate.detail.volume", { from: vol(a.volume), to: vol(b.volume) }));
    parts.push(...placeDetails(a, b));
    if (row.type !== "import" && a.owned !== b.owned) {
      parts.push(t("file.importUpdate.detail.owned", { from: fmtCount(a.owned), to: fmtCount(b.owned) }));
    }
    const err = row.verdict === "broken" ? b.error : null;
    if (err) {
      const message = featureErrorText({ feature_id: row.id, message: err.message, ...(err.code ? { code: err.code } : {}) },
        undefined, features as never);
      parts.push(t("file.importUpdate.detail.error", { message }));
    }
  }
  return t("file.importUpdate.row", { feature: label, verdict, detail: parts.join(", ") }).trim();
}

/** Update import `featureId` from its source. See the module comment. */
export async function updateImportFromSource(
  store: DocumentStore,
  geometry: GeometryBackend,
  featureId: string,
  ui: UpdateUi = defaultUi(),
): Promise<UpdateOutcome> {
  const f = store.document.features.find((x) => x.id === featureId);
  if (!f || f.type !== "import") return "gone";
  const name = f.name;
  if (!geometry.reimportGeometry || !geometry.compareImport) {
    await ui.report(t("file.importUpdate.unavailable"));
    return "unavailable";
  }
  const res = await store.runBusy(t("file.importUpdate.busy", { name }), (onStarted) =>
    geometry.reimportGeometry!({
      format: f.format as ImportFormat,
      ...(f.source ? { path: f.source } : {}),
      ...(f.sourceHash ? { sourceHash: f.sourceHash } : {}),
      name,
    }, onStarted));
  if (res.ok && "missing" in res) {
    await ui.report(f.source
      ? t("file.importUpdate.missing", { name, path: f.source })
      : t("file.importUpdate.missingNoPath", { name }));
    return "missing";
  }
  if (!res.ok) {
    if (res.cancelled) return "cancelled";
    await ui.report(t("file.importUpdate.failed", { name, reason: res.message }));
    return "failed";
  }

  const fields = importResultFields(res);
  const old = f as unknown as Record<string, unknown>;
  const geometryKeys = IMPORT_RESULT_KEYS.filter((k) => !PROVENANCE_KEYS.has(k));
  if (geometryKeys.every((k) => same(old[k], fields[k]))) {
    // The current importer makes exactly this body: record that it did, so
    // the document stops being offered the update, and change nothing else.
    const prov = importProvenance(res);
    if (!same(Object.fromEntries(Object.keys(prov).map((k) => [k, old[k]])), prov)) store.updateFeature(featureId, prov);
    ui.note(t("file.importUpdate.current", { name }));
    return "current";
  }

  // The comparison builds the import with exactly the fields the update will
  // write; a field the new result no longer has is sent as null (removed).
  const patch: Record<string, unknown> = {};
  for (const k of IMPORT_RESULT_KEYS) {
    if (fields[k] !== undefined) patch[k] = fields[k];
    else if (k in old) patch[k] = null;
  }
  const cmp = await store.runBusy(t("file.importUpdate.comparing", { name }), (onStarted) =>
    geometry.compareImport!(store.buildDocument(), featureId, patch, onStarted));
  if (!cmp.ok) {
    if (cmp.cancelled) return "cancelled";
    await ui.report(t("file.importUpdate.failed", { name, reason: cmp.message }));
    return "failed";
  }

  const lines: string[] = [];
  if (res.from === "path" && f.source) lines.push(t("file.importUpdate.fromPath", { path: f.source }));
  if (res.sourceChanged && f.source) lines.push(t("file.importUpdate.sourceChanged", { path: f.source }));
  const features = store.document.features;
  const labels = new Map(cmp.rows.map((r) => [r.id, featureLabel(features, r.id)]));
  const go = await ui.confirm(cmp.rows, { title: t("file.importUpdate.title", { name }), lines, labels });
  if (!go) return "kept";

  // Applied to the feature as it is NOW: the document stayed editable while
  // the sidecar worked, so a rename made meanwhile is kept.
  const cur = store.document.features.find((x) => x.id === featureId);
  if (!cur || cur.type !== "import") return "gone";
  const next: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(cur)) {
    if (!(IMPORT_RESULT_KEYS as readonly string[]).includes(k)) next[k] = v;
  }
  Object.assign(next, fields);
  store.replaceFeature(featureId, next as unknown as Feature);
  ui.note(t("file.importUpdate.applied", { name }));
  return "applied";
}

/** After a document opens: one notice naming the imports an older importer
 *  made, with an Update action that walks them one at a time (each with its
 *  own comparison). Nothing runs unless the user presses it. */
export async function offerImportUpdates(store: DocumentStore, geometry: GeometryBackend): Promise<void> {
  if (!geometry.reimportGeometry || !geometry.compareImport) return;
  const stale = outdatedImports(store.document);
  if (!stale.length) return;
  const { toast } = await import("../ui/toast");
  const first = stale[0]!;
  const path = store.filePath;
  toast(t("file.importUpdate.outdated", { count: stale.length, n: fmtCount(stale.length), name: first.name }), {
    kind: "info",
    timeout: 0,
    action: {
      label: t("file.importUpdate.outdatedAction"),
      onClick: () => {
        void (async () => {
          for (const f of stale) {
            // the user opened something else meanwhile: these ids are not its
            if (store.filePath !== path) return;
            const out = await updateImportFromSource(store, geometry, f.id);
            if (out === "cancelled" || out === "unavailable") return;
          }
        })();
      },
    },
  });
}

/** The app's dialogs and toasts. */
export function defaultUi(): UpdateUi {
  return {
    async confirm(rows, ctx) {
      const { chooseAfterList } = await import("../ui/choice");
      const items = [
        ...ctx.lines,
        ...rows.map((r) => describeCompareRow(r, ctx.labels.get(r.id) ?? r.id)),
      ];
      // The safe answer first: Enter keeps the current import.
      const pick = await chooseAfterList(ctx.title, items, [
        { value: "keep", label: t("file.importUpdate.keep") },
        { value: "apply", label: t("file.importUpdate.apply") },
      ]);
      return pick === "apply";
    },
    async report(message) {
      const { toast } = await import("../ui/toast");
      toast(message, { kind: "warning" });
    },
    note(message) {
      void import("../ui/toast").then(({ toast }) => toast(message, { kind: "info" }));
    },
  };
}
