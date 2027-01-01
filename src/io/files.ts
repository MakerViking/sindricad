// File I/O: save/open the document JSON and export STEP/STL/3MF. Uses Tauri
// native dialogs + fs when running in the app; falls back to browser
// download/upload in a plain dev browser. Export always writes server-side: we
// get a path from the native save dialog and hand it to the sidecar, which
// writes the file directly (no fs round-trip through the webview).

import type { DocumentStore } from "../document/store";
import type { GeometryBackend } from "../geometry/client";
import type { CadDocument, ExportFormat, Feature, FeatureError, ImportFormat, ImportReply, InsertReply } from "../types";
import { displayBodyName, savedBuildDocument, savedPalette } from "../document/store";
import { featureErrorText } from "../geometry/featureErrorText";
import { clearMovedRecovery, clearRecovery } from "./recovery";
import { noteRecent } from "./recentFiles";
import { openInDefaultFolder, inDefaultFolder } from "./defaultFolder";
import { exportLooks } from "../appearance/presets";
import { localeTag, sourceOf, t } from "../i18n";
import { crumb } from "../diagnostics/breadcrumbs";
import { fmtCount } from "../ui/units";
import { exportReport } from "./exportReport";

const isTauri = () => "__TAURI_INTERNALS__" in window;
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const baseName = (path: string) => path.split(/[\\/]/).pop() ?? path;
const formatCount = fmtCount; // grouped, active locale — see ui/units

/** Every geometry hash the document references, and the mesh keys worth
 *  carrying. Rust turns these into container entries; the frontend collects them
 *  because it is the one that owns the document. */
function referencedHashes(store: DocumentStore): string[] {
  const out = new Set<string>();
  for (const f of store.document.features ?? []) {
    if (f.type === "import" && f.geom) out.add(f.geom);
  }
  return [...out];
}

/** The import sources a save carries (container.rs `source/`), once each: the
 *  mesh files the document's imports were read from, where a copy was kept
 *  (`sourceEmbedded`). They are what lets "Update import from source" run on
 *  a machine that never had the file. Rust skips any it cannot find, so a
 *  missing copy never stops a save. */
export function referencedSources(store: DocumentStore): { hash: string; format: string }[] {
  const seen = new Map<string, string>();
  for (const f of store.document.features ?? []) {
    if (f.type !== "import" || f.sourceEmbedded !== true || typeof f.sourceHash !== "string") continue;
    if (!MESH_IMPORT_FORMATS.has(f.format)) continue;
    if (!seen.has(f.sourceHash)) seen.set(f.sourceHash, f.format);
  }
  return [...seen].map(([hash, format]) => ({ hash, format }));
}

/** The canvas images a save carries (container.rs `canvas/`), once each. A
 *  canvas holds only the sha256 of its image; the bytes are in the app's canvas
 *  store (io/canvasImages.ts), and Rust copies them into the file. One Rust
 *  cannot find is skipped rather than failing the save, and that canvas then
 *  opens as "image missing", never as a broken document. */
export function referencedCanvasImages(store: DocumentStore): { hash: string; ext: string }[] {
  const seen = new Map<string, string>();
  for (const c of store.document.canvases ?? []) {
    if (!seen.has(c.image.hash)) seen.set(c.image.hash, c.image.ext);
  }
  return [...seen].map(([hash, ext]) => ({ hash, ext }));
}

/** The formats whose source is embedded (sidecar import_source.MESH_FORMATS):
 *  a STEP or BREP is exact already, and a STEP assembly can be huge. */
export const MESH_IMPORT_FORMATS: ReadonlySet<string> = new Set(["stl", "3mf", "obj", "glb"]);

/** The provenance an import reply carries, as the feature stores it. Empty
 *  for a sidecar that predates provenance, so its features are unchanged. */
export function importProvenance(res: Extract<ImportReply, { ok: true }>): {
  sourceHash?: string; importerVersion?: number; sourceEmbedded?: true;
} {
  return {
    ...(typeof res.sourceHash === "string" ? { sourceHash: res.sourceHash } : {}),
    ...(typeof res.importerVersion === "number" ? { importerVersion: res.importerVersion } : {}),
    ...(res.sourceEmbedded === true ? { sourceEmbedded: true as const } : {}),
  };
}

/** The fields of an `import` feature that come from the import's RESULT
 *  rather than from the user (id, name, format, source stay): exactly what
 *  "Update import from source" replaces, and what it removes when the new
 *  result no longer has them (IMPORT_RESULT_KEYS). */
export function importResultFields(res: Extract<ImportReply, { ok: true }>): Record<string, unknown> {
  return {
    geom: res.geom,
    solid: res.solid,
    ...(res.meshOnly ? { meshOnly: true as const } : {}),
    ...(res.keepCavities ? { keepCavities: true as const } : {}),
    ...(res.noUnify ? { noUnify: true as const } : {}),
    ...(res.color !== undefined ? { color: res.color } : {}),
    ...(res.nodes !== undefined ? { nodes: res.nodes } : {}),
    ...(res.parts !== undefined ? { parts: res.parts } : {}),
    ...importProvenance(res),
  };
}
export const IMPORT_RESULT_KEYS = ["geom", "solid", "meshOnly", "keepCavities", "noUnify", "color", "nodes", "parts",
  "sourceHash", "importerVersion", "sourceEmbedded"] as const;

/** Write the document as a container at `path`. Returns an error message, or
 *  null on success.
 *
 *  Goes through Rust, NOT the sidecar: `sidecar.rs` does not auto-respawn, so a
 *  save that needed the geometry engine would be impossible for the whole rest
 *  of the session once it died — with unsaved work on screen. Saving needs no
 *  geometry anyway; the blobs are already bytes on disk. */
async function writeContainer(store: DocumentStore, path: string): Promise<string | null> {
  const { invoke } = await import("@tauri-apps/api/core");
  let report: { skippedCanvases?: string[] } | null;
  try {
    report = await invoke<{ skippedCanvases?: string[] } | null>("container_save", {
      path,
      documentJson: store.toJSON(),
      hashes: referencedHashes(store),
      meshKeys: [],
      sources: referencedSources(store),
      canvases: referencedCanvasImages(store),
    });
  } catch (e) {
    return errMsg(e);
  }
  // Saved, but without some canvas images (missing or damaged in the local
  // store): Rust kept going rather than fail the save. Say which canvases.
  const skipped = new Set(report?.skippedCanvases ?? []);
  if (skipped.size) {
    const names = store.canvases.filter((c) => skipped.has(c.image.hash)).map((c) => c.name);
    const { toast } = await import("../ui/toast");
    toast(t("canvas.notSaved", {
      count: names.length,
      names: new Intl.ListFormat(localeTag(), { type: "conjunction" }).format(names),
    }), { kind: "warning" });
  }
  // what is saved here was built here: no notice about it at the next open
  await import("./patternCopiesNotice")
    .then(({ patternCopiesSaved }) => patternCopiesSaved(store.document, path))
    .catch(() => {}); // never a failed save: at worst the notice shows once more
  return null;
}

/** Save: write to the current path if known, else behave like Save As. */
export async function saveDocument(store: DocumentStore) {
  if (isTauri() && store.filePath) {
    const err = await saveToCurrentPath(store);
    if (err) await reportError(t("file.error.save", { path: store.filePath, reason: err }));
  } else {
    await saveDocumentAs(store);
  }
}

/** Ctrl+S's write, without its dialogs: the container at the document's
 *  current path, marked saved, noted in the recent list, its recovery slot
 *  cleared. An error message, or null once it is on disk. Shared with an
 *  agent's doc_save, which must save exactly as Ctrl+S does and must never put
 *  up a native dialog (no one is there to dismiss it). */
export async function saveToCurrentPath(store: DocumentStore): Promise<string | null> {
  const path = store.filePath;
  if (!isTauri() || !path) return t("file.error.noPath");
  const err = await writeContainer(store, path);
  if (err) return err;
  store.markSaved(path);
  noteRecent(path);
  // the on-disk file is now the truth. Awaited: a Save at the window's close
  // is followed by the window going away, and the slot must be gone first or
  // the next launch offers to recover what was just saved.
  await clearRecovery(path);
  return null;
}

/** Save As: always prompt for a path (or download in a plain browser). */
export async function saveDocumentAs(store: DocumentStore) {
  if (isTauri()) {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const path = await save({
      filters: [{ name: t("file.filter.document"), extensions: ["sindri"] }],
      defaultPath: store.filePath ?? inDefaultFolder(`${store.fileName}.sindri`),
    });
    if (path) {
      const err = await writeContainer(store, path);
      if (err) {
        await reportError(t("file.error.save", { path, reason: err }));
        return;
      }
      const from = store.filePath;
      store.markSaved(path);
      noteRecent(path);
      await clearRecovery(path); // awaited for the same reason as in Save
      // the autosave has been writing under the OLD path until now
      if (from !== path) await clearMovedRecovery(from);
    }
  } else {
    // Plain dev browser: no Tauri, so no container. Geometry lives in the
    // sidecar's blob store either way, so this download is the document only —
    // useful for inspecting a feature tree, NOT a portable file. Canvas images
    // likewise stay in this browser's own store (canvasImages.ts, IndexedDB):
    // the file reopens with them here, and shows them missing anywhere else.
    downloadText(`${store.fileName}.sindri`, store.toJSON());
  }
}

/** Stand between the user and losing unsaved work, and leave no stale recovery
 *  snapshot behind. Returns true when the caller may proceed to replace the
 *  document, false when the user backed out.
 *
 *  This exists because of a field report (Doug Smith, #20): "a close file option
 *  with a save / discard option so you can work on another model and do not get
 *  asked to recover the previous model". Two separate holes produced that:
 *
 *   - New asked a BINARY "discard?" — there was no way to say "save it first" —
 *     and on discard it left the autosave slot on disk. The next launch duly
 *     offered to recover a document the user had deliberately abandoned.
 *   - Open had no guard at all: it replaced the document silently, unsaved
 *     changes and all, and left the same stale slot.
 *
 *  Discarding CLEARS the slot, which is the half that makes the recovery prompt
 *  mean what its own comment claims it means ("the app died with unsaved work")
 *  rather than "you once pressed New". */
export async function confirmDiscardChanges(store: DocumentStore, title: string): Promise<boolean> {
  if (!store.dirty) return true;
  const { choose } = await import("../ui/choice");
  // Save stays first: choose() focuses the first button, so Enter saves.
  const pick = await choose<"save" | "discard" | "cancel">(title, [
    { value: "save", label: t("file.close.save"), hint: t("file.close.saveHint") },
    { value: "discard", label: t("common.discard"), hint: t("file.close.discardHint") },
    { value: "cancel", label: t("common.cancel"), hint: t("file.close.cancelHint") },
  ]);
  if (pick === "save") {
    await saveDocument(store);
    // Save As can be cancelled at the native dialog, which leaves the document
    // dirty and unsaved. Treat that as "I changed my mind", not as consent to
    // throw the work away.
    return !store.dirty;
  }
  if (pick === "discard") {
    await clearRecovery(store.filePath);
    return true;
  }
  return false; // Cancel / Esc / dismissed
}

/** File ▸ Open. `confirmReplace` is the unsaved-changes guard, and it runs
 *  AFTER the pick and only when the pick is a document that will replace this
 *  one. Open also takes mesh and STEP files, which are ADDED to this document;
 *  asking "save before opening another document?" in front of those offered a
 *  Discard (which clears the recovery slot) for a document that was never
 *  going to be replaced, and told a user bringing a STEP into their model that
 *  the model was about to go away (Doug 29). */
export async function openDocument(
  store: DocumentStore,
  geometry: GeometryBackend,
  confirmReplace: () => Promise<boolean> = async () => true,
) {
  if (isTauri()) {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const path = await open({
      multiple: false,
      ...openInDefaultFolder(),
      // MCAD-style: Open takes our document AND mesh/CAD files (imported as a
      // body), routed by extension below — so users can just "open" an STL.
      filters: [
        { name: t("file.filter.allSupported"), extensions: ["sindri", "json", "stl", "3mf", "step", "stp", "obj", "glb"] },
        { name: t("file.filter.document"), extensions: ["sindri", "json"] },
        { name: t("file.filter.meshCad"), extensions: ["stl", "3mf", "step", "stp", "obj", "glb"] },
      ],
    });
    if (typeof path !== "string") return;
    const ext = path.split(".").pop()?.toLowerCase();
    if (ext === "sindri" || ext === "json") {
      if (!(await confirmReplace())) return;
      await openDocumentAtPath(store, path, geometry);
    } else {
      await importPath(store, geometry, path); // a mesh / CAD file → import as a body
    }
  } else {
    const text = await uploadText();
    if (text) {
      if (!(await confirmReplace())) return;
      try {
        store.load(text);
      } catch (e) {
        await reportError(t("file.error.openDocument", { reason: errMsg(e) }));
      }
    }
  }
}

/** What happened when we tried to open a document.
 *  "unreadable" means the file is gone or corrupt — callers may forget it.
 *  "newerFormat" means the file is fine and this build is too old, so the
 *  recent-files entry must SURVIVE: dropping it would delete the one affordance
 *  the user has for finding the file again, in the same breath as telling them
 *  to upgrade.
 *  "cancelled" means the user kept the document on screen at the unsaved-changes
 *  prompt: nothing was read, so the row and the screen stay too. */
export type OpenOutcome = "ok" | "unreadable" | "newerFormat" | "cancelled";

/** True if `text` is a ZIP archive rather than JSON — i.e. a v5 packaged
 *  document this build cannot read.
 *
 *  `readTextFile` decodes with a NON-FATAL TextDecoder, so a zip's invalid bytes
 *  become U+FFFD instead of throwing: the read SUCCEEDS and `JSON.parse` is what
 *  fails. The local-file header is pure ASCII ("PK" followed by two control
 *  bytes), so it survives that decode intact and we can diagnose from the text
 *  we already hold — no second read, and no binary fs permission (the webview
 *  has none, by design). Matching on "PK" alone is deliberate: it also catches
 *  the empty and spanned-archive headers, and anything starting "PK" is not a
 *  JSON document regardless. */
export function looksLikeContainer(text: string): boolean {
  return text.startsWith("PK");
}

/** Rewrite a pre-v5 document's inline base64 BREP into blob-store references.
 *  Returns the original text unchanged on ANY failure — this is an optimisation
 *  of the on-disk format, never a precondition for opening a file. */
async function migrateInlineGeometry(text: string, geometry: GeometryBackend): Promise<string> {
  try {
    const doc = JSON.parse(text) as CadDocument;
    const legacy = (doc.features ?? []).filter(
      (f): f is Extract<Feature, { type: "import" }> =>
        f.type === "import" && typeof f.brep === "string" && !f.geom,
    );
    if (!legacy.length) return text;

    const migrated = await geometry.migrateGeometry(
      legacy.map((f) => ({ id: f.id, brep: f.brep as string })),
    );
    if (!migrated.length) return text;

    const byId = new Map(migrated.map((m) => [m.id, m.geom]));
    for (const f of doc.features ?? []) {
      if (f.type !== "import") continue;
      const geom = byId.get(f.id);
      // Only drop the inline copy for features that actually got a hash; a body
      // that failed to migrate keeps its base64 and still rebuilds.
      if (geom) {
        f.geom = geom;
        delete f.brep;
      }
    }
    return JSON.stringify(doc);
  } catch {
    return text;
  }
}

/** Open a .sindri/.json document at a known path (no dialog) — shared by Open…
 *  and the welcome screen's recent-files list. `confirmReplace` is the
 *  unsaved-changes guard, asked before anything is read; Open… asks its own
 *  after the pick and leaves the default.
 *
 *  A v5 document is a ZIP and is read by Rust, which also extracts its geometry
 *  into the blob store before returning. A pre-v5 document is plain JSON and is
 *  read as text exactly as it always was.
 *
 *  NOTE on ordering: `store.load()` ends by firing a rebuild SYNCHRONOUSLY,
 *  before `markSaved(path)` below has run — so that first rebuild sees the
 *  PREVIOUS document's path. That is harmless here only because geometry is
 *  resolved by content hash out of the blob store, which needs no path at all.
 *  Do not add anything to the rebuild path that depends on `store.filePath`. */
export async function openDocumentAtPath(
  store: DocumentStore,
  path: string,
  geometry?: GeometryBackend,
  confirmReplace: () => Promise<boolean> = async () => true,
): Promise<OpenOutcome> {
  if (!(await confirmReplace())) return "cancelled";
  const base = baseName(path);
  let text: string;
  let wasContainer = false;
  try {
    ({ text, wasContainer } = await readDocumentText(path));
  } catch (e) {
    // Rust's container errors are already user-facing sentences (a newer
    // container format, a damaged archive, geometry that does not match its
    // manifest), so pass them through rather than wrapping them in ours.
    await reportError(t("file.error.open", { name: base, reason: errMsg(e) }));
    return "unreadable";
  }
  // One-way v4 -> v5, done on the PARSED text before `load()` rather than by
  // patching the store afterwards: patching would record an undo entry, mark a
  // freshly-opened document dirty, and fire a second rebuild. If anything here
  // fails — a dead sidecar, an unreadable legacy body — `text` is untouched and
  // the document opens exactly as it did before, still carrying its inline copy.
  if (!wasContainer && geometry) text = await migrateInlineGeometry(text, geometry);

  try {
    // Throws before mutating anything: load() parses first (store.ts), so a
    // file we can't read leaves the open document untouched.
    store.load(text);
  } catch (e) {
    if (looksLikeContainer(text)) {
      await reportError(t("file.error.newerFormat", { name: base }));
      return "newerFormat";
    }
    await reportError(t("file.error.open", { name: base, reason: errMsg(e) }));
    return "unreadable";
  }
  store.markSaved(path); // freshly opened == clean, with a known path
  noteRecent(path);
  // Imports an older importer made are OFFERED an update, never re-run: one
  // notice, nothing changes unless the user presses Update.
  if (geometry) void import("./importUpdate").then(({ offerImportUpdates }) => offerImportUpdates(store, geometry));
  // Pattern copies of polygons, slots and text build since 2026-12: said once
  // per file that has them (patternCopiesNotice.ts).
  void Promise.all([import("./patternCopiesNotice"), import("../ui/toast")]).then(([{ notePatternCopies }, { toast }]) =>
    notePatternCopies(store.document, path, (m) => toast(m, { kind: "info", timeout: 0 })));
  return "ok";
}

/** A .sindri/.json document's JSON text, read without touching the open
 *  document. A v5 container is read by Rust, which also extracts its geometry
 *  into the blob store before returning, so a build can resolve it at once; a
 *  pre-v5 document is plain JSON. Throws Rust's own user-facing sentence for a
 *  damaged archive or a newer container format. Shared by Open and Insert >
 *  Part from File. */
async function readDocumentText(path: string): Promise<{ text: string; wasContainer: boolean }> {
  const { invoke } = await import("@tauri-apps/api/core");
  const wasContainer = await invoke<boolean>("container_is_container", { path });
  const text = wasContainer
    ? await invoke<string>("container_open", { path })
    : await (await import("@tauri-apps/plugin-fs")).readTextFile(path);
  return { text, wasContainer };
}

/** What every export writes: the model the way it is on screen. `document` is
 *  the document as BUILT (store.buildDocument(): nothing past the rollback
 *  marker, no suppressed feature, and the `bodyVisibility` the sidecar reads to
 *  leave hidden bodies out of the file), and `bodies` are the built bodies the
 *  user has not hidden. Exports used to send store.document, the whole saved
 *  timeline, so a file could hold features and bodies nobody was looking at.
 *
 *  `refusal` names why nothing should be exported right now, or is null:
 *  - "toolOpen": a tool's live preview is on screen. The built document then
 *    carries that uncommitted feature (and an edit rolls the model back to the
 *    feature being edited), so what is shown is not the committed model. An
 *    export is refused rather than run against a second, preview-free build,
 *    whose body ids would not be the ones on screen.
 *  - "allHidden": bodies built, but the user hid every one of them.
 *  - "nothing": nothing built at all. */
export function visibleModel(store: DocumentStore) {
  const built = store.buildState.result?.bodies ?? [];
  const bodies = built.filter((b) => store.isBodyVisible(b.id));
  const refusal = store.hasPreview ? "toolOpen" : !bodies.length ? (built.length ? "allHidden" : "nothing") : null;
  return { document: store.buildDocument(), bodies, refusal } as const;
}

/** The sentence for a visibleModel refusal (literal keys, so i18n:check sees them). */
function exportRefusalText(refusal: "toolOpen" | "allHidden" | "nothing"): string {
  if (refusal === "toolOpen") return t("file.export.toolOpen");
  return refusal === "allHidden" ? t("file.export.allHidden") : t("file.export.nothing");
}

export async function exportModel(store: DocumentStore, geometry: GeometryBackend) {
  if (!isTauri()) {
    console.warn("export needs the native app (a real filesystem path)");
    return;
  }
  const { bodies, refusal } = visibleModel(store);
  if (refusal) {
    await reportError(exportRefusalText(refusal));
    return;
  }
  // With several bodies, ask what to export: all merged, each as its own file, or
  // one specific body. A single-body doc skips straight to the save dialog.
  const opts: { body?: string; separate?: boolean } = {};
  if (bodies.length > 1) {
    const { choose } = await import("../ui/choice");
    const scope = await choose<"all" | "separate" | "one">(t("file.export.whichBodies"), [
      { value: "all", label: t("file.export.allInOne"), hint: t("file.export.bodiesMerged", { count: bodies.length }) },
      { value: "separate", label: t("file.export.eachSeparately"), hint: t("file.export.fileCount", { count: bodies.length }) },
      { value: "one", label: t("file.export.specificBody"), hint: t("file.export.pickOne") },
    ]);
    if (!scope) return;
    if (scope === "separate") {
      opts.separate = true;
    } else if (scope === "one") {
      const picked = await choose<string>(
        t("file.export.whichBody"),
        bodies.map((b) => ({ value: b.id, label: store.bodyName(b.id) ?? b.name })),
      );
      if (!picked) return;
      opts.body = picked;
    }
  }

  const { save } = await import("@tauri-apps/plugin-dialog");
  const path = await save({
    filters: [
      { name: "STEP", extensions: ["step", "stp"] },
      { name: "STL", extensions: ["stl"] },
      { name: "3MF", extensions: ["3mf"] },
      { name: "GLB (glTF)", extensions: ["glb"] },
    ],
    // "separate" derives one file per body as "<base>-<body>.<ext>", so name the base.
    defaultPath: inDefaultFolder(opts.separate ? "parts.step" : "part.step"),
  });
  if (!path) return;
  await runExport(store, geometry, path, extToFormat(path), opts);
}

/** A body name as a file name that Windows, macOS and Linux all take, or "" when
 *  nothing of it is left. The sidecar's _safe_part_filename is the same rule for
 *  the files it names itself (separate bodies). */
export function safeFileStem(name: string): string {
  let s = name.replace(/\s+/g, " ").replace(/\p{C}/gu, "").replace(/[\\/:*?"<>|]+/g, "_").replace(/^[_. ]+|[_. ]+$/g, "");
  const bytes = new TextEncoder();
  while (bytes.encode(s).length > 200) s = [...s].slice(0, -1).join(""); // file systems cap a name at 255 BYTES
  s = s.replace(/[_. ]+$/, "");
  const device = (s.split(".")[0] ?? "").trimEnd();
  return /^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[1-9\u00b9\u00b2\u00b3])$/i.test(device) ? `_${s}` : s;
}

/** Export ONE body straight to `fmt` (right-click a body ▸ Export ▸ STL…/3MF…):
 *  no which-bodies question, and the save dialog offers only that format, named
 *  after the body. */
export async function exportBody(
  store: DocumentStore,
  geometry: GeometryBackend,
  bodyId: string,
  fmt: "stl" | "3mf",
) {
  if (!isTauri()) {
    console.warn("export needs the native app (a real filesystem path)");
    return;
  }
  const body = store.buildState.result?.bodies?.find((b) => b.id === bodyId);
  if (!body) return;
  // the body is named outright, so only a live preview stops it (hidden is fine)
  if (visibleModel(store).refusal === "toolOpen") {
    await reportError(t("file.export.toolOpen"));
    return;
  }
  const name = safeFileStem(store.bodyName(bodyId) ?? body.name) || "part";
  const { save } = await import("@tauri-apps/plugin-dialog");
  let path = await save({
    filters: [{ name: fmt.toUpperCase(), extensions: [fmt] }],
    defaultPath: inDefaultFolder(`${name}.${fmt}`),
  });
  if (!path) return;
  // Linux save dialogs do not always append the filter's extension, and the
  // format is decided here, not by what the user typed.
  if (!path.toLowerCase().endsWith(`.${fmt}`)) path = `${path}.${fmt}`;
  await runExport(store, geometry, path, fmt, { body: bodyId });
}

/** Run an export to a chosen path and report the result: the written files,
 *  and any feature whose geometry is missing from them. Shared by File ▸ Export
 *  and the per-body Export. */
async function runExport(
  store: DocumentStore,
  geometry: GeometryBackend,
  path: string,
  fmt: ExportFormat,
  opts: { body?: string; separate?: boolean },
) {
  // GLB carries one material per body, so it needs the palette and each body's
  // slot; the other formats ignore both.
  // Wrapped exactly like importPath's runBusy below, and for the same reason:
  // an export replays the whole feature history, so on a large document it runs
  // for as long as an import does with nothing on screen to show it and nothing
  // for Cancel to attach to. onStarted hands back the request id so a cancel
  // targets THIS export — the document stays editable meanwhile, so any rebuild
  // the user triggers would otherwise be the "most recent" op.
  const res = await store.runBusy(
    t("file.export.busy", { name: baseName(path) }),
    (onStarted) => geometry.export(visibleModel(store).document, fmt, path, {
      ...opts,
      palette: store.colorPalette,
      bodyColors: store.bodyColorsMap(),
      bodyNames: store.shownBodyNames(),
      appearance: exportLooks(store.bodyAppearances), // GLB only: how each body looks
    }, onStarted),
  );
  if (!res.ok) {
    // The user stopped it: they know, so say nothing. Reporting their own
    // action back as "Export failed: cancelled" is the bug this avoids.
    if (res.cancelled) return;
    await reportError(t("file.error.export", { reason: res.message ?? t("common.unknownError") }));
    return;
  }
  // Confirm what was written — list every file for "separate", the single path
  // otherwise — and NAME any features whose geometry is missing from the export
  // (export-what-built: one red feature no longer blocks the whole print loop).
  // Notes about a file that was written in full (open edges, very dense) are
  // listed as notes, and only a missing feature puts "with warnings" in the
  // title: see exportReport.
  const written = res.paths?.length ? res.paths : res.path ? [res.path] : [];
  const report = exportReport(res.warnings, "export", store.document.features, store.namedBodies(store.buildState.result?.bodies));
  const lines = [...written, ...report.lines];
  if (lines.length) {
    const { listModal } = await import("../ui/choice");
    const title = report.failed
      ? t("file.export.doneTitleWarnings", { count: written.length })
      : t("file.export.doneTitle", { count: written.length });
    await listModal(title, lines);
  }
}

/** File > Export's write, without its dialogs: the VISIBLE model (or one body)
 *  to `path` as `fmt`, through the same busy wrapper and the same sidecar op,
 *  with the same refusals (visibleModel). For an agent's doc_export, which must
 *  never put up a native dialog. */
export async function exportVisibleTo(
  store: DocumentStore,
  geometry: GeometryBackend,
  path: string,
  fmt: ExportFormat,
  opts: { body?: string; separate?: boolean } = {},
): Promise<{ ok: true; paths: string[]; warnings: FeatureError[] } | { ok: false; code: string; message: string; feature_id?: string }> {
  const { refusal } = visibleModel(store);
  // a named body may be hidden (as with right-click Export); only a live preview stops it
  if (refusal && (refusal === "toolOpen" || !opts.body)) {
    return { ok: false, code: refusal, message: exportRefusalText(refusal) };
  }
  const res = await store.runBusy(
    t("file.export.busy", { name: baseName(path) }),
    (onStarted) => geometry.export(visibleModel(store).document, fmt, path, {
      ...opts,
      palette: store.colorPalette,
      bodyColors: store.bodyColorsMap(),
      bodyNames: store.shownBodyNames(),
      appearance: exportLooks(store.bodyAppearances), // GLB only: how each body looks
    }, onStarted),
  );
  if (!res.ok) {
    return {
      ok: false, code: res.cancelled ? "cancelled" : (res.code ?? "exportFailed"), message: res.message ?? t("common.unknownError"),
      ...(res.feature_id !== undefined ? { feature_id: res.feature_id } : {}),
    };
  }
  return { ok: true, paths: res.paths?.length ? res.paths : res.path ? [res.path] : [], warnings: res.warnings ?? [] };
}

export function extToFormat(path: string): ExportFormat {
  const ext = path.split(".").pop()?.toLowerCase();
  if (ext === "stl") return "stl";
  if (ext === "3mf") return "3mf";
  // NOTE: this function is TOTAL — an unrecognised extension falls through to
  // STEP rather than erroring. Miss a format here and the user gets a STEP file
  // wearing the extension they asked for, with no error anywhere.
  if (ext === "glb") return "glb";
  return "step";
}

// The slicer preset the exported project should land on — minimal keys Orca needs
// to select the user's Snapmaker U1 machine on "open as project". Stage D.v2 (CLI)
// overrides these with a fully-flattened config via `opts.settings`.
const U1_PROJECT_SETTINGS: Record<string, unknown> = {
  printer_model: "Snapmaker U1",
  printer_variant: "0.4",
  version: "2.4.0.0",
};

/** Export a colored multi-material 3MF PROJECT (Orca format): one object per body,
 *  palette slot → toolhead, so the multi-color palette actually prints. With
 *  `opts.path` it writes there silently (Stage D staging → open in Orca); without,
 *  it prompts with a save dialog. Returns the written path, or null (cancelled /
 *  error). Palette/bodyColors/bodyNames are threaded explicitly — they live in
 *  store side-maps, never inside `document`. */
export async function exportPrintProject(
  store: DocumentStore,
  geometry: GeometryBackend,
  opts: { path?: string; settings?: Record<string, unknown> } = {},
): Promise<string | null> {
  if (!isTauri()) {
    console.warn("print export needs the native app (a real filesystem path)");
    return null;
  }
  if (!geometry.exportProject) {
    await reportError(t("file.export.needsSidecar"));
    return null;
  }
  const { bodies, refusal } = visibleModel(store);
  if (refusal) {
    await reportError(exportRefusalText(refusal));
    return null;
  }

  let path = opts.path;
  if (!path) {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const base = store.fileName.replace(/\.sindri$/i, "") || "part";
    const picked = await save({
      filters: [{ name: t("file.filter.project3mf"), extensions: ["3mf"] }],
      defaultPath: inDefaultFolder(`${base}.3mf`),
    });
    if (!picked) return null;
    path = picked;
  }

  if (!(await confirmUnassignedPalette(store, bodies.map((b) => b.id)))) return null;

  // Same busy/cancel treatment as exportModel and importPath — this path
  // tessellates every body at export grade before writing the project, so it is
  // every bit as long-running as a plain export on a large document.
  const res = await store.runBusy(
    t("file.export.busy", { name: baseName(path) }),
    (onStarted) => geometry.exportProject!(visibleModel(store).document, path, {
      palette: store.colorPalette,
      bodyColors: store.bodyColorsMap(),
      bodyNames: store.shownBodyNames(),
      settings: { ...U1_PROJECT_SETTINGS, ...(opts.settings ?? {}) },
    }, onStarted),
  );
  if (!res.ok) {
    if (res.cancelled) return null;  // the user stopped it — not an error
    await reportError(t("file.error.printExport", { reason: res.message ?? t("common.unknownError") }));
    return null;
  }
  void warnPrintAssignments(store, bodies.map((b) => b.id));
  // Only surface a modal when the sidecar had something to say (a feature that
  // didn't build, or a note such as open edges): the silent-staging path
  // (Stage D) shouldn't pop a dialog on the happy path. Only a missing feature
  // earns "with warnings" in the title.
  if (res.warnings?.length) {
    const report = exportReport(res.warnings, "export", store.document.features, store.namedBodies(store.buildState.result?.bodies));
    const { listModal } = await import("../ui/choice");
    const title = report.failed ? t("file.export.projectDoneWarnings") : t("file.export.projectDone");
    await listModal(title, [res.path ?? path, ...report.lines]);
  }
  return res.path ?? path;
}

/** Ask before exporting a project that curates colors but assigns none.
 *
 *  A palette entry paints nothing on its own: color is per BODY, bound by
 *  right-clicking a body (Browser row or viewport) and picking a slot. Someone
 *  who has built a four-slot palette has plainly said "I want multi-color", so
 *  exporting that as one object on extruder 1 is worth a question — the toast
 *  after the fact arrives once Orca is already open, which is where this was
 *  field-reported.
 *
 *  Gated on a CUSTOMISED palette so it cannot nag the ordinary single-color
 *  export: an untouched default palette with no assignments is just a plain
 *  print, not a mistake. Returns false only if the user cancels. */
async function confirmUnassignedPalette(store: DocumentStore, bodyIds: string[]): Promise<boolean> {
  if (!needsUnassignedConfirm(store, bodyIds)) return true;
  const { ask } = await import("@tauri-apps/plugin-dialog");
  return ask(t("file.export.unassignedBody"), {
    title: t("file.export.unassignedTitle"),
    kind: "warning",
    okLabel: t("file.export.anyway"),
    cancelLabel: t("common.cancel"),
  });
}

/** Does any built face carry a palette slot of its own? Today that means a
 *  texture feature's `colorSlot`, surfaced per face by the sidecar as
 *  `textureColorSlots` and painted in the viewport by main.ts's
 *  computeTexturePaint. */
function hasFacePaint(store: DocumentStore): boolean {
  for (const b of store.buildState.result?.bodies ?? []) {
    if (b.textureColorSlots?.some((s) => s != null)) return true;
  }
  return false;
}

/** The decision behind that prompt, split out so it is testable without a
 *  dialog: a curated palette, and no color assigned ANYWHERE.
 *
 *  Face-level color counts. A texture feature's `colorSlot` is a real assignment
 *  that the viewport paints and — since the project writer learned per-triangle
 *  `paint_color` — the export now carries too, so a document colored entirely
 *  that way must not be told it "will print in a single color". Warning on it
 *  would be this prompt's own defect pointing the other way. */
export function needsUnassignedConfirm(store: DocumentStore, bodyIds: string[]): boolean {
  if (store.paletteIsDefault()) return false;
  if (!bodyIds.length) return false;
  if (hasFacePaint(store)) return false;
  return slotUsage(store, bodyIds).unassigned === bodyIds.length;
}

/** Which palette slots this set of bodies prints on, and how many bodies carry
 *  no assignment at all (project3mf sends those to slot 0 / extruder 1). Pure
 *  local state — no printer, no await. */
function slotUsage(store: DocumentStore, bodyIds: string[]): { usedSlots: Set<number>; unassigned: number } {
  const assigned = store.bodyColorsMap();
  const usedSlots = new Set<number>();
  let unassigned = 0;
  for (const id of bodyIds) {
    const slot = assigned[id];
    if (slot == null) {
      unassigned++;
      usedSlots.add(0); // project3mf defaults unassigned bodies to slot 0
    } else {
      usedSlots.add(slot);
    }
  }
  return { usedSlots, unassigned };
}

/** Used slots whose toolhead has no filament loaded. Best-effort and bounded to
 *  1.5s client-side (the shared Rust HTTP client has a 10s timeout — a warning
 *  arriving that late is worse than none). An unreachable, slow or unconfigured
 *  printer yields [] meaning UNKNOWN, never "empty". */
async function emptyPrinterSlots(usedSlots: Set<number>): Promise<number[]> {
  try {
    const { activePrinterId, printerFilaments } = await import("../print/printerClient");
    const timeout = new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 1500));
    const filaments = await Promise.race([printerFilaments(activePrinterId()), timeout]);
    return [...usedSlots].filter((s) => !filaments[s]?.present).sort((a, b) => a - b);
  } catch {
    return []; // printer offline/slow/unconfigured — best-effort by design
  }
}

/** Post-export check: warn when bodies went out unassigned (they print as
 *  extruder 1), or when a used slot has no filament loaded on the printer.
 *
 *  The two halves are deliberately INDEPENDENT. The unassigned count is pure
 *  local state and must be reported whether or not a printer answers. It used to
 *  be computed inside the printer probe's `try`, after an `await` that rejects
 *  on a 1.5s timeout, so an offline, slow or unconfigured U1 swallowed the one
 *  warning that needs no printer at all — the export went out monochrome and
 *  said nothing. Field-reported: a curated four-slot palette, zero assignments,
 *  one object on extruder 1, no warning anywhere. Never blocks or fails the
 *  export itself. */
export async function warnPrintAssignments(store: DocumentStore, bodyIds: string[]) {
  const { usedSlots, unassigned } = slotUsage(store, bodyIds);
  const empty = await emptyPrinterSlots(usedSlots);
  if (!empty.length && !unassigned) return;
  const parts: string[] = [];
  if (empty.length) {
    const slots = new Intl.ListFormat(localeTag()).format(empty.map((s) => String(s + 1)));
    parts.push(t("file.export.emptySlots", { count: empty.length, slots }));
  }
  if (unassigned) parts.push(t("file.export.unassignedBodies", { count: unassigned }));
  const { toast } = await import("../ui/toast");
  const details = new Intl.ListFormat(localeTag()).format(parts);
  toast(t("file.export.warnSummary", { details }), { kind: "warning" });
}


/** Import an external mesh / B-rep file (STL / 3MF / STEP / OBJ) as a new body.
 *  The sidecar reads the file by path and returns an embeddable BREP payload, so
 *  this needs the native app (a real filesystem path), like export. */
export async function importModel(store: DocumentStore, geometry: GeometryBackend) {
  if (!isTauri()) {
    console.warn("import needs the native app (a real filesystem path)");
    return;
  }
  const { open } = await import("@tauri-apps/plugin-dialog");
  const path = await open({
    multiple: false,
    ...openInDefaultFolder(),
    filters: [
      { name: t("file.filter.allSupported"), extensions: ["stl", "3mf", "step", "stp", "obj", "glb"] },
      { name: "STL", extensions: ["stl"] },
      { name: "3MF", extensions: ["3mf"] },
      { name: "STEP", extensions: ["step", "stp"] },
      { name: "OBJ", extensions: ["obj"] },
      { name: "GLB (glTF)", extensions: ["glb"] },
    ],
  });
  if (typeof path !== "string") return;
  await importPath(store, geometry, path);
}

/** Nearest palette slot to a '#RRGGBB' colour, by squared RGB distance, or null
 *  when the palette is empty or the colour is unparseable.
 *
 *  Deliberately MATCHES rather than extends. The palette is the U1's filament
 *  list — four physical slots — not a display palette, so a slot means "print
 *  this in filament N". Auto-adding an imported model's colour would claim a
 *  filament the printer doesn't have loaded. */
export function nearestPaletteSlot(
  hex: string,
  palette: { name: string; color: string }[],
): number | null {
  const rgb = (s: string): [number, number, number] | null => {
    const t = s.trim().replace(/^#/, "");
    if (!/^[0-9a-f]{6}$/i.test(t)) return null;
    return [parseInt(t.slice(0, 2), 16), parseInt(t.slice(2, 4), 16), parseInt(t.slice(4, 6), 16)];
  };
  const want = rgb(hex);
  if (!want || !palette.length) return null;
  let best: number | null = null;
  let bestD = Infinity;
  for (let i = 0; i < palette.length; i++) {
    const got = rgb(palette[i]?.color ?? "");
    if (!got) continue;
    const d = (want[0] - got[0]) ** 2 + (want[1] - got[1]) ** 2 + (want[2] - got[2]) ** 2;
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

/** The path of the most recently CANCELLED import, so a retry is one click.
 *  Session state on purpose — it never touches the document, so nothing about a
 *  cancelled import can be saved, shared, or opened on another machine. */
let lastCancelledImport: string | null = null;

/** The path a cancelled import used, or null. */
export function cancelledImportPath(): string | null {
  return lastCancelledImport;
}

// Viewport capability, MEASURED post-Phase-A on real WebKitGTK: about 60 fps at
// 1,000 bodies, falling to 27-37 fps at 3,060. The residual is draw-call bound
// at 2 calls per body, which is why the threshold is a BODY count and not a
// triangle count. Merging draw calls across bodies is the only lever left and it
// breaks three shipped invariants (per-body `.visible`, etag reuse, move-ghost
// translation), so these numbers are the honest limit rather than a bug.
const SMOOTH_BODY_LIMIT = 1000;
const SLOW_BODY_LIMIT = 3000;

/** What to tell the user about a document this size, or null when it will be
 *  fine. Separated from the import flow so the thresholds can be tested without
 *  a dialog, a backend or a viewport.
 *
 *  The point is to say what the document will be like BEFORE the viewport is
 *  built. The counts are known at import time, so the alternative to saying it
 *  is letting the user discover it as a freeze and conclude the app is broken. */
export function describeImportCapability(bodies: number): string | null {
  if (!Number.isFinite(bodies) || bodies <= SMOOTH_BODY_LIMIT) return null;
  // `count` drives the plural form; `n` is the same number with the locale's
  // thousands separator, which interpolation would otherwise strip.
  const params = { count: bodies, n: formatCount(bodies), smooth: formatCount(SMOOTH_BODY_LIMIT), slow: formatCount(SLOW_BODY_LIMIT) };
  if (bodies <= SLOW_BODY_LIMIT) return t("file.import.manyBodies", params);
  return t("file.import.tooManyBodies", params);
}

/** Bodies an import feature will produce: one per assembly leaf, or a single
 *  body when the file carried no tree. */
export function importedBodyCount(res: { parts?: { node: number; faces: number }[] }): number {
  return res.parts?.length ?? 1;
}

// Why the sidecar did not fit curved surfaces, as locale keys. Kept as a map so
// an unknown reason (a sidecar newer than this build) stays SILENT rather than
// surfacing as a half-sentence about a reason this build cannot name.
//
// ONLY "checks" IS REACHABLE TODAY. The sidecar's `_fit_surfaces` writes that
// one reason and no other: a fit that simply found nothing curved returns the
// body unchanged and says nothing, because "there was nothing to recognise" is
// not news. The other two are the plan's reason set, kept here so a newer
// sidecar that grows a density screen renders correctly with no frontend
// change. Neither has ever been sent, so neither has been seen by a user; if
// one is wired up, re-check its wording against what that screen actually does
// before shipping it.
const FIT_SKIP_REASONS: Record<string, string> = {
  // forward compatibility only, see above
  dense: "file.import.fitSkipped.dense",
  coarse: "file.import.fitSkipped.coarse",
  // the fit built, then failed a geometry gate (volume, watertightness, validity)
  checks: "file.import.fitSkipped.checks",
};

function isCount(n: number | undefined): n is number {
  return typeof n === "number" && Number.isFinite(n) && n >= 0;
}

/** What to tell the user about surface fitting on a mesh import, or null when
 *  there is nothing to say. Pure, so the wording can be tested without a
 *  backend, a file or a toast.
 *
 *  Fitting is invisible otherwise: a faceted import and a fitted one both "work",
 *  and the user only finds out which they got when press/pull refuses on a wall
 *  that is still tessellation. So an import that came back partly faceted has to
 *  say so, with both counts, and one that recognised nothing at all has to stay
 *  quiet rather than announcing a zero on the path that has not changed.
 *
 *  THE SILENCE IS DELIBERATE AND THE RELEASE NOTES SAY SO. Cones, spheres and
 *  tori are recognised only when they share an axis with a recognised cylinder,
 *  so a mesh whose curves are all of them on their own (a lone dome, a plain
 *  cone) comes back with fitted 0, no skip reason, and no toast, on a body where
 *  most faces will refuse Press/Pull. The CHANGELOG used
 *  to promise "a message after the import" flat, which was untrue for exactly
 *  that import; it now promises one only when something was recognised. If this
 *  is ever changed to speak up on fitted 0, the branch belongs AFTER the
 *  fitSkipped lookup below, not before it: a declined fit has faceted > 0 too,
 *  and preempting it would replace a true sentence with a false one. */
export function describeSurfaceFit(res: { fitted?: number; faceted?: number; fitSkipped?: string; fitOffMm?: number }): string | null {
  if (isCount(res.fitted) && res.fitted > 0) {
    const found = t("file.import.recognised", { count: res.fitted, n: formatCount(res.fitted) });
    // A leftover count the sidecar did not send (or sent as nonsense) is not
    // worth guessing at: say what was recognised and stop.
    if (!isCount(res.faceted)) return found;
    const rest = res.faceted === 0
      ? t("file.import.noneFaceted")
      : t("file.import.stayedFaceted", { count: res.faceted, n: formatCount(res.faceted) });
    return t("file.import.fitSummary", { recognised: found, faceted: rest });
  }
  // The import gate refused the fit for distance (M2) and the flat faces
  // shipped: say how far off the fit was when the sidecar measured it.
  if (res.fitSkipped === "offMesh") {
    return typeof res.fitOffMm === "number" && Number.isFinite(res.fitOffMm) && res.fitOffMm > 0
      ? t("file.import.fitSkipped.offMesh", { d: formatMm2(res.fitOffMm) })
      : t("file.import.fitSkipped.offMeshPlain");
  }
  const key = res.fitSkipped ? FIT_SKIP_REASONS[res.fitSkipped] : undefined;
  return key ? t(key) : null;
}

/** A distance in mm at two significant digits, in the active locale. */
function formatMm2(mm: number): string {
  const digits = Math.max(0, 1 - Math.floor(Math.log10(Math.abs(mm))));
  return new Intl.NumberFormat(localeTag(), {
    maximumSignificantDigits: 2, minimumFractionDigits: 0, maximumFractionDigits: Math.min(20, digits + 1),
  }).format(mm);
}

/** The import gate's codes the app can word (sidecar errors.IMPORT_CHECK). A
 *  code missing here falls back to the sentence without a reason, never to
 *  silence. */
const IMPORT_CHECK_CODES = new Set([
  "checkInvalid", "checkSlit", "checkPointLoop", "checkOffMesh", "checkFacetOff", "checkSurfaceOff",
  "checkLooseTolerance", "checkOpened", "checkLostPart", "checkEmptySolid", "checkInsideOut",
  "checkInsideOutside", "checkVolume", "checkError",
]);

/** What the import gate's record says that the other toasts do not: shells of
 *  the mesh that were inside out and were turned round, the through-cuts the
 *  profile pass rebuilt as exact outlines, and the crash retry that imported
 *  the mesh without merging its faces. Empty when none. Pure. */
export function describeImportCheck(
  res: { importCheck?: { flipped?: number; recognise?: boolean; profiles?: number } },
): string[] {
  const c = res.importCheck;
  if (!c) return [];
  const out: string[] = [];
  if (isCount(c.flipped) && c.flipped > 0) {
    out.push(t("file.import.flipped", { count: c.flipped, n: formatCount(c.flipped) }));
  }
  if (isCount(c.profiles) && c.profiles > 0) {
    out.push(t("file.import.profiles", { count: c.profiles, n: formatCount(c.profiles) }));
  }
  if (c.recognise === false) out.push(t("file.import.recognitionOff"));
  return out;
}

/** What to tell the user about an import that came back as read-only REFERENCE
 *  geometry instead of as an editable body, or null when it did not.
 *
 *  This is the one message the import path cannot afford to drop. These meshes
 *  used to be REFUSED with a sentence explaining why; degrading them instead is
 *  strictly better only if the explanation survives, because a body that
 *  silently refuses every modelling operation reads as the app being broken.
 *  That is the whole reason the sidecar sends a structured reason rather than
 *  just setting `solid: false`.
 *
 *  An unrecognised `why` from a newer sidecar returns null rather than throwing
 *  or rendering a raw key: the caller is a toast on a successful import, and a
 *  reason we cannot word is not worth breaking the import over. Pure, so the
 *  wording is testable without a backend, a file or a toast. */
export function describeReferenceImport(res: { reference?: {
  why: string; faces?: number; limit?: number; bodies?: number;
  bodyIndex?: number; bodyCount?: number; directions?: number; triangles?: number;
  code?: string | null; dVertMax?: number;
}; fitSkipped?: string }): string | null {
  const ref = res.reference;
  if (!ref) return null;
  // A scan is a different KIND of reference body, not a detailed solid: there
  // is no B-rep behind it, so the shared summary's "Thicken turns it into a
  // solid" would be false. It gets its own whole message.
  if (ref.why === "tooManyTriangles") {
    return isCount(ref.triangles) && isCount(ref.limit)
      ? t("file.import.reference.tooManyTriangles", {
          n: formatCount(ref.triangles), limit: formatCount(ref.limit) })
      : t("file.import.reference.scan");
  }
  // Same scan body, different cause: the mesh was UNDER the triangle limit,
  // but the solid build still failed (a real scan's degenerate/self-
  // intersecting triangles defeated the sewing step). No counts to report —
  // the reason is the mesh's quality, not its size — and still no Thicken.
  if (ref.why === "failedToBuildSolid") {
    return t("file.import.reference.failedToBuildSolid");
  }
  // Same scan body, rarer and worse cause: the solid build took the whole
  // geometry worker down (a native crash, no Python exception to catch), and
  // the sidecar retried as a scan on the worker it respawned. Still no counts,
  // still no Thicken — the mesh behind this body was never even measured.
  if (ref.why === "workerCrashed") {
    return t("file.import.reference.workerCrashed");
  }
  // The import gate (M2) refused every solid it could build from this mesh: a
  // scan again, and the reason names the check that refused the last try. An
  // unknown code still says the import is a scan, without the reason.
  if (ref.why === "failedCheck") {
    if (ref.code && IMPORT_CHECK_CODES.has(ref.code)) {
      const d = typeof ref.dVertMax === "number" && Number.isFinite(ref.dVertMax) ? formatMm2(ref.dVertMax) : "?";
      return t("file.import.reference.failedCheck", { reason: t(`file.import.check.${ref.code}`, { d }) });
    }
    return t("file.import.reference.failedCheckPlain");
  }
  // After the gate turned a fit down (for distance, or a fit that failed its
  // checks), the flat faces shipped and THEY are over the limit: the usual
  // wording would talk about recognising curves, next to a toast that just
  // said the curves were dropped.
  const flat = res.fitSkipped === "offMesh" || res.fitSkipped === "checks";
  let why: string | null = null;
  if (ref.why === "unmerged" && isCount(ref.faces) && isCount(ref.limit)) {
    why = t("file.import.reference.unmerged", { n: formatCount(ref.faces), limit: formatCount(ref.limit) });
  } else if (ref.why === "tooManyFacetDirections" && isCount(ref.directions)) {
    why = flat
      ? t("file.import.reference.tooManyFacetDirectionsFlat", { n: formatCount(ref.directions) })
      : t("file.import.reference.tooManyFacetDirections", { n: formatCount(ref.directions) });
  } else if (ref.why === "tooManyFaces" && flat && isCount(ref.faces) && isCount(ref.limit)) {
    why = t("file.import.reference.tooManyFacesFlat", { n: formatCount(ref.faces), limit: formatCount(ref.limit) });
  } else if (ref.why === "tooManyFaces" && isCount(ref.faces) && isCount(ref.limit)) {
    // The body index is sent only for a multi-body file, where "which one" is
    // an actual question; naming "body 1 of 1" would be noise.
    why = isCount(ref.bodyIndex) && isCount(ref.bodyCount)
      ? t("file.import.reference.tooManyFacesInBody", {
          index: formatCount(ref.bodyIndex), count: formatCount(ref.bodyCount),
          n: formatCount(ref.faces), limit: formatCount(ref.limit) })
      : t("file.import.reference.tooManyFaces", {
          n: formatCount(ref.faces), limit: formatCount(ref.limit) });
  } else if (ref.why === "tooManyTotalFaces" && isCount(ref.faces)
             && isCount(ref.bodies) && isCount(ref.limit)) {
    why = t("file.import.reference.tooManyTotalFaces", {
      n: formatCount(ref.faces), bodies: formatCount(ref.bodies),
      limit: formatCount(ref.limit) });
  } else if (ref.why === "notWatertight") {
    // The only reason here that is NOT about a limit: the mesh was replaned
    // successfully and came out small and fast, and still did not close. It
    // carries no counts, so it needs no isCount guard.
    why = t("file.import.reference.notWatertight");
  }
  // A known reason whose counts did not arrive still has to say the body is
  // read-only — that half of the message does not depend on the numbers.
  if (why === null && !KNOWN_REFERENCE_REASONS.has(ref.why)) return null;
  return t("file.import.reference.summary", { why: why ?? "" }).trim();
}

const KNOWN_REFERENCE_REASONS = new Set([
  "tooManyFacetDirections", "tooManyFaces", "tooManyTotalFaces", "notWatertight", "unmerged",
]);


async function importPath(store: DocumentStore, geometry: GeometryBackend, path: string) {
  const fmt = extToImportFormat(path);
  // runBusy is what makes the operation VISIBLE and stoppable: an import used to
  // run with no busy state at all, so the timeline showed nothing and there was
  // nothing for a Cancel button to attach to. onStarted hands back the request
  // id so a cancel targets this import specifically.
  // Mesh first, then swap: the bare triangles are drawn as soon as the sidecar
  // has read them (store.importPreview, drawn by the viewport), and taken down
  // once the import's own body is built, or the import is stopped or fails.
  try {
    await importPathShown(store, geometry, path, fmt);
  } finally {
    store.setImportPreview(null);
  }
}

async function importPathShown(store: DocumentStore, geometry: GeometryBackend, path: string, fmt: ImportFormat) {
  const res = await store.runBusy(
    t("file.import.busy", { name: baseName(path) }),
    (onStarted) => geometry.importGeometry(path, fmt, onStarted, (p) => store.setImportPreview(p)),
  );
  if (!res.ok) {
    if (res.cancelled) {
      // The user stopped it: say nothing (they know) and add NOTHING to the
      // document. The path is remembered in SESSION state only — a placeholder
      // feature would persist into the saved .sindri and reference a path that
      // may not exist on another machine.
      lastCancelledImport = path;
      return;
    }
    await reportError(t("file.error.import", { name: baseName(path), reason: res.message ?? t("file.error.unreadableFile") }));
    return;
  }
  lastCancelledImport = null;
  const id = store.nextId();
  // The build that brings the file in is part of the import, not a separate
  // "Rebuilding" after it: it carries the import's label, and a Cancel during it
  // takes the feature back out, as a Cancel during the read does (field report
  // 464987ad, where the build was the minute-long part and Cancel left the
  // import behind to load again on the next edit).
  const built = store.addFeatureAndBuild({
    id,
    type: "import",
    format: fmt,
    name: res.name,
    geom: res.geom,
    source: path,
    solid: res.solid,
    ...(res.meshOnly ? { meshOnly: true as const } : {}),
    ...(res.keepCavities ? { keepCavities: true as const } : {}),
    // decides the rebuild like keepCavities: the crash retry's bodies are
    // exploded without the face merge that may have crashed the engine
    ...(res.noUnify ? { noUnify: true as const } : {}),
    ...(res.color !== undefined ? { color: res.color } : {}),
    // the file's assembly tree, when it had one. Spread the same way `color` is,
    // so an import with no tree produces exactly the feature it always did.
    ...(res.nodes !== undefined ? { nodes: res.nodes } : {}),
    ...(res.parts !== undefined ? { parts: res.parts } : {}),
    // Which bytes and which importer made it, and whether a copy rides in the
    // document. Spread like the rest: absent from an older sidecar.
    ...importProvenance(res),
  }, t("file.import.busy", { name: baseName(path) }));

  // Say what the document will be like while the user is still deciding what to
  // do with it, rather than letting them discover it as a freeze and conclude
  // the app is broken. Non-blocking on purpose: this is a heads-up about a
  // measured limit, not a refusal, and everything except orbiting is unaffected.
  const capability = describeImportCapability(importedBodyCount(res));
  // What the fitter made of the mesh. Second toast rather than one merged
  // sentence: the two are about different things (how the document will FEEL vs
  // what it is made of), and either can be absent.
  const surfaces = describeSurfaceFit(res);
  // Why the body is read-only, when it is. Its own toast, and a WARNING rather
  // than info: the other two are observations about a body the user can model
  // with, this one says they cannot, which is the thing they will otherwise
  // discover as every tool refusing.
  const reference = describeReferenceImport(res);
  // What the import gate turned round or switched off (M2): an inside-out mesh
  // the import fixed, and the crash retry. Info, like the surfaces toast.
  const checked = describeImportCheck(res);
  // A file past the embed cap: the document keeps its hash and path only, so
  // "Update import from source" will need the original file.
  const notEmbedded = describeSourceNotEmbedded(res);
  if (capability || surfaces || reference || checked.length || notEmbedded) {
    const { toast } = await import("../ui/toast");
    if (notEmbedded) toast(notEmbedded, { kind: "info" });
    if (capability) toast(capability, { kind: "info" });
    if (surfaces) toast(surfaces, { kind: "info" });
    for (const line of checked) toast(line, { kind: "info" });
    if (reference) toast(reference, { kind: "warning" });
  }

  const outcome = await built;
  if (outcome === "cancelled") {
    // Same answer as a Cancel during the read: nothing stays in the document,
    // and the path is remembered for a retry.
    lastCancelledImport = path;
    return;
  }
  if (outcome === "gone") return;

  // Carry the file's own colour onto the body it produced. The body doesn't
  // exist until the rebuild runs, and its id is positional, so find the bodies
  // this feature owns via faceOwners in the build that just finished.
  // setBodyColorSlot is a display-only overlay write, so this adds no second
  // undo step.
  if (res.color === undefined) return;
  const slot = nearestPaletteSlot(res.color, store.colorPalette);
  if (slot === null) return;
  for (const b of store.buildState.result?.bodies ?? []) {
    if (b.faceOwners?.some((owner) => owner === id)) store.setBodyColorSlot(b.id, slot);
  }
}

/** The sentence for an import whose source file is too big to carry inside
 *  the document, or null. Sizes in whole MiB, grouped in the active locale. */
export function describeSourceNotEmbedded(res: { sourceNotEmbedded?: { bytes: number; limit: number } }): string | null {
  const n = res.sourceNotEmbedded;
  if (!n || !isCount(n.bytes) || !isCount(n.limit)) return null;
  const mib = (b: number) => formatCount(Math.max(1, Math.round(b / (1024 * 1024))));
  return t("file.import.sourceNotEmbedded", { size: mib(n.bytes), limit: mib(n.limit) });
}

/** The assembly tree an inserted part is stored with: the sidecar's, with each
 *  part named and coloured the way the OTHER document showed it. Renames and
 *  palette slots live in that document's overlays, keyed on its positional
 *  body ids, which is why the sidecar reports the source id behind each part.
 *
 *  A rename the user gave a body there wins, including the "<rename> (n)" a
 *  split piece of a renamed body is shown by. Otherwise a part of several
 *  keeps its built name, and a part of ONE body keeps the file's name: for a
 *  screw saved as "M3x10.sindri" that says more than "Body1".
 *
 *  `color` is the '#RRGGBB' of the body's slot in THAT document's palette. It
 *  is matched against this document's palette after the build (the palette is
 *  the printer's filament list, so a slot number from another file means
 *  nothing here), and absent for a body that had no slot. Pure, so it is
 *  testable without a file, a dialog or a backend. */
export function insertedNodes(
  res: Pick<Extract<InsertReply, { ok: true }>, "nodes" | "parts" | "bodies" | "pieceOf">,
  source: Pick<CadDocument, "bodyNames" | "palette" | "bodyColors">,
): { name: string; parent: number | null; color?: string }[] {
  // The other file is untrusted input: only a string is a name or a colour,
  // only a number a slot, whatever shape the maps around them arrived in.
  const field = <T>(map: unknown, id: string, type: "string" | "number"): T | undefined => {
    const v = map && typeof map === "object" ? (map as Record<string, unknown>)[id] : undefined;
    return typeof v === type ? (v as T) : undefined;
  };
  const own = (id: string) => field<string>(source.bodyNames, id, "string");
  const palette = savedPalette(source as CadDocument);
  const nodes = res.nodes.map((n) => ({ ...n }));
  res.parts.forEach((part, i) => {
    const id = res.bodies[i];
    const node = nodes[part.node];
    if (id === undefined || !node) return;
    const shown = displayBodyName(id, own, (b) => res.pieceOf[b]);
    if (shown !== undefined) node.name = shown;
    const slot = field<number>(source.bodyColors, id, "number");
    const color = slot === undefined ? undefined : field<string>(palette[slot], "color", "string");
    if (color) node.color = color;
  });
  return nodes;
}

/** Same file, as far as a path can tell: separators normalised, and case
 *  folded on a drive-letter path (Windows paths are case-insensitive). */
function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    const s = p.replace(/\\/g, "/");
    return /^[a-z]:\//i.test(s) ? s.toLowerCase() : s;
  };
  return norm(a) === norm(b);
}

/** Insert ▸ Part from File: bring the visible bodies of another SindriCAD
 *  document into this one, to check how parts fit (Doug 29: fasteners,
 *  standoffs and inserts shared across projects).
 *
 *  COPIED, not linked. The bodies land as ONE ordinary `import` feature, the
 *  same shape an assembly STEP import makes (format "brep", a flat blob plus an
 *  assembly tree), so saving, undo, Move and the Browser's grouping all work
 *  unchanged. The one addition is `intact` on the rows of its parts of several
 *  solids (see the `import` feature in types.ts). Later edits to the other file
 *  do not follow it in.
 *
 *  The other file is built exactly as Open would build it (savedBuildDocument),
 *  because its renames and colours are keyed on positional body ids and only
 *  that build numbers the bodies the same way. The sidecar builds it without
 *  touching this document's warm cache. */
export async function insertPartFromFile(store: DocumentStore, geometry: GeometryBackend) {
  if (!isTauri() || !geometry.insertDocument) {
    console.warn("insert needs the native app and the Python geometry engine");
    return;
  }
  const { open } = await import("@tauri-apps/plugin-dialog");
  const path = await open({
    multiple: false,
    ...openInDefaultFolder(),
    filters: [{ name: t("file.filter.document"), extensions: ["sindri", "json"] }],
  });
  if (typeof path !== "string") return;
  const base = baseName(path);
  // What is copied is the file ON DISK, so this would bring in the last save of
  // the open document rather than what is on screen. Pattern and Mirror are the
  // tools for repeating bodies within one document.
  if (store.filePath && samePath(store.filePath, path)) {
    await reportError(t("file.insert.self"));
    return;
  }

  // Everything that reads the other file sits inside this try: it is someone's
  // file, and a malformed one must come back as a sentence, not a stack trace.
  let source: CadDocument;
  let document: CadDocument;
  let warnings: string[];
  try {
    const parsed: unknown = JSON.parse((await readDocumentText(path)).text);
    if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as CadDocument).features)) {
      throw new Error(t("file.error.unreadableFile"));
    }
    source = parsed as CadDocument;
    ({ document, warnings } = savedBuildDocument(source));
  } catch (e) {
    await reportError(t("file.error.insert", { name: base, reason: errMsg(e) }));
    return;
  }
  const name = base.replace(/\.(sindri|json)$/i, "") || base;
  const label = t("file.insert.busy", { name: base });
  const insertDocument = geometry.insertDocument.bind(geometry);
  const res = await store.runBusy(label, (onStarted) => insertDocument(document, name, onStarted));
  if (!res.ok) {
    if (res.cancelled) return; // the user stopped it: they know
    await reportError(t("file.error.insert", { name: base, reason: featureErrorText(res, []) }));
    return;
  }

  const nodes = insertedNodes(res, source);
  const id = store.nextId();
  const built = store.addFeatureAndBuild({
    id,
    type: "import",
    format: "brep",
    name,
    geom: res.geom,
    source: path,
    solid: res.solid,
    nodes,
    parts: res.parts,
  }, label);

  // What did not come across, said while the part is arriving rather than left
  // for the user to find. A file from a newer version is read best-effort.
  const notes: { text: string; kind: "info" | "warning" }[] = warnings.map((w) => ({ text: w, kind: "warning" }));
  const capability = describeImportCapability(importedBodyCount(res));
  if (capability) notes.push({ text: capability, kind: "info" });
  if (res.failed) {
    notes.push({ text: t("file.insert.failed", { count: res.failed, n: formatCount(res.failed), name: base }), kind: "warning" });
  }
  if (res.appearanceLost) {
    notes.push({
      text: t("file.insert.appearanceLost", { count: res.appearanceLost, n: formatCount(res.appearanceLost), name: base }),
      kind: "info",
    });
  }
  if (notes.length) {
    const { toast } = await import("../ui/toast");
    for (const n of notes) toast(n.text, { kind: n.kind });
  }

  if ((await built) !== "built") return;
  // Colours, by tree node: matched into THIS palette by colour, as an import's
  // file colour is (nearestPaletteSlot says why it matches rather than
  // extends). The store puts them on the bodies this feature builds and takes
  // them off again when it stops building them, as on an undo: body ids are
  // positional, so a colour written once would stay for the next body to take
  // the id. A display-only overlay write: no second undo step.
  const palette = store.colorPalette;
  const slots = new Map<number, number>();
  // A colour this palette does not hold is changed to another, and the user is
  // told which became which: they asked for the part's colours.
  const swaps = new Set<string>();
  nodes.forEach((n, i) => {
    if (!n.color) return;
    const slot = nearestPaletteSlot(n.color, palette);
    const here = slot === null ? undefined : palette[slot];
    if (slot === null || !here) return;
    slots.set(i, slot);
    if (here.color.toLowerCase() === n.color.toLowerCase()) return;
    const from = theirColorName(source, n.color);
    swaps.add(t("file.insert.colorPair", { from, to: here.name }));
  });
  store.carryBodyColors(id, res.geom, slots);
  if (swaps.size) {
    const { toast } = await import("../ui/toast");
    toast(t("file.insert.colorsMatched", {
      count: swaps.size, n: formatCount(swaps.size), name: base,
      pairs: new Intl.ListFormat(localeTag()).format([...swaps]),
    }), { kind: "info" });
  }
}

/** What the other document's palette calls `hex` (the first slot holding it),
 *  or the hex itself when no slot there has a usable name. */
function theirColorName(source: Pick<CadDocument, "palette">, hex: string): string {
  for (const s of savedPalette(source as CadDocument)) {
    if (s.color !== hex) continue;
    if (typeof s.name === "string" && s.name.trim()) return s.name.trim();
  }
  return hex;
}

/** File > Save Image's write: the native save dialog, then the PNG bytes to
 *  the path picked. Returns the path written, or null (cancelled / failed, the
 *  failure already reported). A plain dev browser downloads it instead.
 *
 *  Written from here with the fs plugin rather than handed to the sidecar the
 *  way an export is: the bytes already exist in the webview, and the dialog's
 *  pick is what grants this window the right to write that one path. A Linux
 *  dialog may return the name without the ".png" the filter promised, and the
 *  grant is for the name as returned, so when adding the extension is refused
 *  the file is written under the exact name the user chose. */
export async function writeImageFile(bytes: Uint8Array, suggestedName: string): Promise<string | null> {
  if (!isTauri()) {
    const blob = new Blob([bytes as BlobPart], { type: "image/png" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = suggestedName;
    a.click();
    URL.revokeObjectURL(a.href);
    return suggestedName;
  }
  const { save } = await import("@tauri-apps/plugin-dialog");
  const picked = await save({
    filters: [{ name: t("file.filter.png"), extensions: ["png"] }],
    defaultPath: inDefaultFolder(suggestedName),
  });
  if (!picked) return null;
  const { writeFile } = await import("@tauri-apps/plugin-fs");
  const { withPngExtension } = await import("../viewport/presentationShot");
  const path = withPngExtension(picked);
  try {
    await writeFile(path, bytes);
    return path;
  } catch (e) {
    if (path !== picked) {
      try {
        await writeFile(picked, bytes);
        return picked;
      } catch {
        /* report the first failure, it names the path the user expects */
      }
    }
    await reportError(t("file.error.saveImage", { path, reason: errMsg(e) }));
    return null;
  }
}

/** Surface an error to the user — a native dialog in the app, console otherwise.
 *  (Import used to fail silently, which read as "nothing happened".)
 *
 *  Breadcrumbed first, the way a toast is: a native dialog never reaches the
 *  bug reporter on its own, so a STEP import that failed on Windows (1c8e8de1)
 *  arrived with the failure text nowhere in the report. Same shape as toast.ts,
 *  the English text and its key, so support can read a report from any locale. */
async function reportError(msg: string) {
  const src = sourceOf(msg);
  crumb(src ? `[error] ${src.english} <${src.key}>` : `[error] ${msg}`);
  if (isTauri()) {
    const { message } = await import("@tauri-apps/plugin-dialog");
    await message(msg, { title: "SindriCAD", kind: "error" });
  } else {
    console.error(msg);
  }
}

export function extToImportFormat(path: string): ImportFormat {
  const ext = path.split(".").pop()?.toLowerCase();
  if (ext === "stl") return "stl";
  if (ext === "3mf") return "3mf";
  if (ext === "obj") return "obj";
  if (ext === "brep") return "brep";
  if (ext === "glb") return "glb";
  return "step";  // TOTAL, like extToFormat above — see the note there
}

// --- browser fallbacks ---
function downloadText(name: string, text: string) {
  const blob = new Blob([text], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}

function uploadText(): Promise<string | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".sindri,.json,application/json";
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file) return resolve(null);
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => resolve(null);
      reader.readAsText(file);
    };
    input.click();
  });
}
