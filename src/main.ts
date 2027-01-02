import { resolveAppearance, type AppearancePreset } from "./appearance/presets";
import { printColorsView, setPrintColorsView } from "./appearance/printColorsView";
import "./styles.css";
import { applyDocumentLang, localizeStaticChrome, onLocaleChange, trackHoveredKey, setText, t } from "./i18n";
import { openLanguageSettings } from "./ui/languageSettings";
import { Viewport } from "./viewport/viewport";
import type { StandardView } from "./viewport/cameras";
import { Geometry } from "./geometry/client";
import { ENGINE_DOWN, sidecarDeathMessage, watchSidecarDeath, type SidecarDeathPayload } from "./geometry/sidecarDeath";
import { AGENT_WRITES_AVAILABLE, agentState, answer, installAgentBridge, type BridgeDeps } from "./agent/bridge";
import { tauriAuditSink } from "./agent/audit";
import { AgentChips } from "./ui/agentChips";
import { buildErrorStatus, featureErrorText } from "./geometry/featureErrorText";
import { TauriGeometry } from "./geometry/tauriClient";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { watchGlRenderer } from "./diagnostics/glRenderer";
import { COMPAT_SWITCHES, compatSwitches, setCompatSwitch } from "./viewport/gpuQuirks";
import { DocumentStore, EMPTY_DOCUMENT } from "./document/store";
import { soleFeatureForBody } from "./document/bodyMaker";
import { hiddenAsConsumed, sketchConsumers } from "./document/sketchConsumers";
import { Timeline } from "./ui/timeline";
import { isEditableTarget, isImeComposing } from "./ui/focus";
import { BrowserTree } from "./ui/browserTree";
import { Inspector, editHint } from "./ui/inspector";
import { Ribbon } from "./ui/ribbon";
import { mountToolCursor } from "./ui/toolCursor";
import { CommandPalette } from "./ui/commandPalette";
import { SketchPalette } from "./ui/sketchPalette";
import { installKeymap } from "./input/keymap";
import { toggleShortcutHUD } from "./input/shortcuts";
import { checkForUpdates, scheduleStartupUpdateCheck, showAbout } from "./ui/updates";
import { TUTORIALS_URL, GUIDE_URL, openHelp } from "./ui/help";
import { initSpaceMouse, setSpaceMouseConfig, getSpaceMouseMode, setSpaceMouseMode, setSpaceMouseDevice } from "./input/spacemouse";
import { SpaceMouseSettings } from "./ui/spaceMouseSettings";
import { openShortcutSettings } from "./ui/shortcutSettings";
import { CanvasTool } from "./features/canvasTool";
import { saveDocument, saveDocumentAs, openDocument, openDocumentAtPath, exportModel, exportBody, exportPrintProject, importModel, insertPartFromFile, confirmDiscardChanges, saveToCurrentPath, exportVisibleTo, writeImageFile } from "./io/files";
import { SaveImagePanel } from "./ui/saveImage";
import { openInOrca, sendToPrinter } from "./print/printFlow";
import { activePrinterId } from "./print/printerClient";
import { setPrinterPillClick } from "./print/printStatusLine";
import { createBugReporter } from "./ui/bugReporter";
import "./diagnostics/breadcrumbs"; // installs window error listeners (bug-report trail)
import { stickyFact, crumb, isBenignBrowserNoise } from "./diagnostics/breadcrumbs";
import { installAutosave, checkRecovery, clearRecovery } from "./io/recovery";
import { installWindowCloseGuard } from "./io/windowClose";
import { WELCOME_MODAL, WelcomeScreen, welcomeOnStartup, warmAccount } from "./ui/welcome";
import { FundingSupport } from "./ui/funding";
import { startFundingUpdates } from "./tinkeratlas/funding";
import { openSignInDialog, signOutFlow } from "./tinkeratlas/account";
import { publishToTinkerAtlas } from "./tinkeratlas/publish";
import { currentAccount } from "./tinkeratlas/client";
import { Menubar, dismissContextMenu } from "./ui/menu";
import { confirmDeleteFeature } from "./ui/deleteFeature";
import { choose, isChoiceOpen, openModalName, type ChoiceOption } from "./ui/choice";
import { toast, warningToast } from "./ui/toast";
import { StallNotice, wireImportStallNotice } from "./ui/stallNotice";
import { hiddenBodiesCue } from "./ui/hiddenBodiesCue";
import { LoadDebts } from "./viewport/loadDebts";
import { showChunk, showSettledBuild } from "./viewport/buildDisplay";
import { FEATURE_META } from "./ui/featureMeta";
import { SketchOverlay } from "./sketch/overlay";
import { regionUnderCursor } from "./sketch/regionUnderCursor";
import { EDGE_HOVER } from "./viewport/colors3d";
import { SketchMode, type SketchTool } from "./sketch/sketchMode";
import { installSketchPaste, noteDocumentReplaced, sketchClipOfFeature } from "./sketch/sketchClip";
import { setTextBackend } from "./sketch/textCache";
import { solveSketch, initSolver } from "./sketch/solver";
import { ExtrudeTool } from "./features/extrudeTool";
import { EdgeFeatureTool } from "./features/edgeFeatureTool";
import { PressPullTool } from "./features/pressPullTool";
import { FaceOffsetTool } from "./features/faceOffsetTool";
import { takeOneBodyFaces } from "./features/oneBodyFaces";
import { FaceOwnerSelection } from "./features/faceOwnerSelection";
import { LoftTool } from "./features/loftTool";
import { MoveTool } from "./features/moveTool";
import { MeasureTool } from "./features/measureTool";
import { SectionTool, type SectionAxis } from "./features/sectionTool";
import { PlaneOffsetTool } from "./features/planeOffsetTool";
import { TextureTool } from "./features/textureTool";
import { TextOnFaceTool } from "./features/textOnFaceTool";
import { ThreadTool } from "./features/threadTool";
import { SplitTool } from "./features/splitTool";
import { diagBodyName, diagnosticText, splitWarningsToShow, toastsWarnings, WarningToasts } from "./features/splitWarnings";
import { createFeatureStarters, TOOL_BUSY_MESSAGE } from "./features/featureStarters";
import { OwnCommit } from "./features/ownCommit";
import { repairableDiagFor } from "./features/repickReference";
import { planeOf, activeDatumPlanes, datumPlaneDef as datumPlaneDefOf } from "./document/planeOf";
import { createContextMenus } from "./ui/contextMenus";
import { createPanels, FloatingPanel } from "./ui/panels";
import { openParamsDialog } from "./ui/paramsDialog";
import { solveSketchFeature } from "./sketch/headlessSolve";
import { setPrompt } from "./ui/prompt";
import { getUnit, setUnit, asUnit, setFieldParams } from "./ui/units";
import { gpuFatalShown, showGpuFatal } from "./ui/gpuFatal";
import { mountWindowControls } from "./ui/windowControls";
import type { Feature, PlaneDef } from "./types";

// Last-resort net: an uncaught error/rejection anywhere shouldn't fail silently
// with just a blank viewport — log it and tell the user something broke.
//
// Benign browser noise is filtered out first. Without that, a ResizeObserver
// loop notification (harmless, and emitted by anything that resizes a canvas)
// reaches the user as "Something went wrong": a 0.1.111 report from someone who
// had just opened the app and done nothing carried seven of them.
//
// The GPU panel silences them too. A machine with no 3D context throws here
// first, and "Something went wrong — check the console" on top of a panel that
// already names the driver, the failure and two things to try is exactly the
// message this reporter got INSTEAD of anything useful.
window.addEventListener("unhandledrejection", (e) => {
  const reason = e.reason;
  if (gpuFatalShown()) return;
  if (isBenignBrowserNoise(reason instanceof Error ? reason.message : reason)) return;
  console.error("Unhandled rejection:", reason);
  toast(t("common.somethingWentWrong"), { kind: "error" });
});
window.onerror = (message, source, lineno, colno, error) => {
  if (gpuFatalShown()) return;
  if (isBenignBrowserNoise(message)) return;
  console.error("Uncaught error:", error ?? message, source, lineno, colno);
  toast(t("common.somethingWentWrong"), { kind: "error" });
};

// The labels index.html ships as markup (SOLID, the view buttons, Fit, Units).
// Before anything connects: this writes "connecting…" into the status pill, so
// a later call would overwrite "ready".
localizeStaticChrome();

// --- core singletons ---
const canvas = document.getElementById("canvas") as HTMLCanvasElement;
const statusEl = document.getElementById("status")!;
const contextTab = document.getElementById("context-tab")!;
const appEl = document.getElementById("app")!;

const geometry = import.meta.env.VITE_GEOM === "rust" ? new TauriGeometry() : new Geometry();
// Kept rather than `void`ed: the DEV-only VITE_OPEN_DOC hook below has to wait
// for the socket before it can open anything. Nothing else awaits it, and the
// app's own behaviour is unchanged.
const geometryReady = geometry.init(); // per-launch sidecar auth token + socket
// Rust's sidecar supervisor (src-tauri/src/sidecar.rs) emits this if the Python
// geometry process crashes after launch, and remembers it for `sidecar_status`,
// which covers an engine that was gone before this page could listen (it could not
// be launched at all). There's no auto-respawn (the per-launch
// auth token would need to rotate live), so tell the user before they keep
// working on top of a dead backend. Guarded to Tauri only — plain `vite` dev
// (no Tauri host) has nothing to emit this and listen() would just reject.
//
// The payload names HOW it died ("killed by SIGKILL (9) — out of memory?"), and
// it is shown rather than swallowed: field reports of this arrive as screenshots
// of the toast, so the message itself has to carry enough to triage from. The
// same line is in sidecar.log, which a bug report attaches.
// `kind` separates a real crash from "the port was already taken", which is not a
// crash at all and needs a different thing asked of the user (bug 2c0cd78a, where
// a taken port was reported as "The geometry engine crashed (exit code 1)") — and
// from "it never started at all", which is what Windows reports 647aadcc /
// 91b20cce / a58966e5 turned out to be (the sidecar exited during import on an
// OpenBLAS allocation failure).
//
// Whatever the kind, the socket behind it is never coming back in this session:
// nothing respawns the sidecar. So this ALSO stops the client's reconnect loop.
// Left running, it settled every queued rebuild with "geometry engine connection
// lost" roughly every 12 seconds — which is all those reporters were ever told,
// and why an extrude looked like it "disappeared" (it was in the timeline; the
// model behind it could not be rebuilt). One message, and a way to ask again.
let engineDown = false;
if ("__TAURI_INTERNALS__" in window) {
  watchGlRenderer(); // GH #17: the renderer WebKit really draws with (diagnostics/glRenderer.ts)
  const onDeath = (death: SidecarDeathPayload) => {
    engineDown = true;
    // haltReconnect emits a status change, which is what repaints the status
    // line through the subscriber further down — this listener deliberately
    // does NOT call setStatus itself, because it can fire on a run where module
    // evaluation stopped early (the no-WebGL2 path throws ~300 lines above the
    // helpers) and setStatus's breadcrumb state would still be in its TDZ.
    if (geometry instanceof Geometry) geometry.haltReconnect(ENGINE_DOWN);
    toast(sidecarDeathMessage(death), {
      kind: "error",
      timeout: 0, // sticky: this ends the session's modelling, it must not scroll away
      action: {
        label: t("common.tryAgain"),
        // `engineDown` is NOT cleared here. Nothing respawns the sidecar, so
        // "Try again" is a re-dial that will usually fail, and clearing the flag
        // put the status line back to "connecting to sidecar…" for the rest of
        // the session — the exact lie this change removes, and unrecoverable
        // because a death is reported only once. It is cleared
        // below, by an actual connection.
        onClick: () => {
          if (geometry instanceof Geometry) geometry.resumeReconnect();
        },
      },
    });
  };
  void watchSidecarDeath({
    listen: (fn) => listen<SidecarDeathPayload>("sidecar:died", (e) => fn(e.payload)),
    status: () => invoke<SidecarDeathPayload | null>("sidecar_status"),
    tokenError: async () => {
      await geometryReady;
      return geometry instanceof Geometry ? geometry.tokenError : null;
    },
    onDeath,
  });
}
// Start on a blank canvas. It used to open a built-in example bracket, which
// meant every launch began by rebuilding geometry nobody asked for, and "File →
// New" was the first thing most people did. Recovery still restores real work
// (checkRecovery below), so the only thing lost is the sample.
const store = new DocumentStore(geometry, EMPTY_DOCUMENT);
// A warning, not info: info is a 3.5 s glance, and these are sentences to read
// (a projected edge that lost its source says how to repair it, 66d7eb71).
store.onWarning = warningToast;

// THE VIEWPORT IS BUILT HERE, NOT AT THE TOP, and the reason is a field report:
// on a machine with no WebGL2 this line throws, module evaluation of main.ts
// ends, and the user is left with index.html's static shell — the logo, and no
// menus at all ("black screen with the logo in the top left", Debian Bookworm,
// NVIDIA G105M on nouveau). three r180 asks for a "webgl2" context and nothing
// else, so an old driver takes the whole application down.
//
// It moved down exactly ONE statement group, to just past the store, because
// showGpuFatal needs `store` and `geometry` to be able to file a bug report —
// that report is the only way such a machine ever tells me what its GL is.
// Nothing between the old position and here touches `viewport`. It is NOT moved
// below the chrome: eleven tools plus the overlay, SketchMode and the SpaceMouse
// all take it eagerly, and reordering this file that far is what shipped 8dc2f87
// (a temporal-dead-zone throw that killed the entire keymap on two public betas).
//
// A machine that cannot draw does not get a degraded CAD app, it gets one screen
// that says why and offers to send the details. Note that installAutosave and
// checkRecovery below never run in that case: a "restore your document?" prompt
// over a panel saying the app cannot draw has nowhere to go, and the snapshot
// stays on disk for the next successful launch.
// THE WINDOW BUTTONS GO UP FIRST, before anything that can throw. The window is
// undecorated, so this row is the only close, minimise and resize the user has,
// and the GPU-fatal path below ends module evaluation ~300 lines before the old
// call site — which left a machine with no WebGL2 showing a panel it could not
// dismiss in a window it could not close. It depends on nothing but the static
// #titlebar from index.html and the Tauri window API, so it is safe this early,
// and it is a no-op in a browser harness.
mountWindowControls(document.getElementById("titlebar")!);

let viewport: Viewport;
try {
  viewport = new Viewport(canvas);
} catch (e) {
  showGpuFatal(e, { store, geometry });
  throw e;
}
viewport.attachStore(store); // the ViewCube's redefined sides live on the document

// crash-safety: periodic recovery snapshots + restore-on-launch prompt
installAutosave(store);
void checkRecovery(store);

const overlay = new SketchOverlay();
viewport.addToScene(overlay.group);
const sketch = new SketchMode(viewport, overlay);
// Ctrl+V in a sketch reads the system clipboard through the engine's own
// paste event (sketchClip.ts): a sketch copied in another SindriCAD window
// pastes here, and anything else leaves the paste to this window's clipboard.
const sketchPaste = installSketchPaste(document, () => sketch.active, (text) => void sketch.pasteClipboard(text));

/** Right-click a sketch > Copy sketch: the whole sketch onto this window's
 *  clipboard and the system's, to paste with Ctrl+V into a sketch in this
 *  window or another. Reads the document only, so it is not a busy-refused
 *  edit. */
function copySketchToClipboard(sketchId: string) {
  const content = sketchClipOfFeature(store.document, sketchId);
  if (!content) {
    toast(t("sketch.clipboard.sketchEmpty"));
    return;
  }
  void SketchMode.copyToClipboard(content).then((os) =>
    toast(t(os ? "sketch.clipboard.sketchCopied" : "sketch.clipboard.sketchCopiedHere")));
}
// File > Save Image (Doug: a clean shaded picture for presentations). The shot
// is the viewport's; this panel only asks for the options and writes the PNG.
const saveImagePanel = new SaveImagePanel({
  render: (opts) => viewport.presentationImage(opts),
  viewSize: () => {
    const r = viewport.domElement.getBoundingClientRect();
    return { width: r.width, height: r.height };
  },
  docName: () => store.fileName,
  blocked: () => (sketch.active ? t("saveImage.finishSketch") : null),
  write: (bytes, name) => writeImageFile(bytes, name),
});
// The window's own close (X, Alt+F4, the WM) asks before unsaved work goes
// (#61). Installed here, past the viewport, so the GPU-fatal screen keeps an
// instant close, and past `sketch`, which it reads. An open sketch is not in
// the store until Finish, so it is committed first: otherwise a clean document
// closed without asking, and Save wrote the document without the sketch.
void installWindowCloseGuard(store, () => t("file.close.confirmQuit"), () => {
  if (sketch.active && sketch.hasDrawnGeometry()) sketch.finish();
});
// params engine ↔ sketcher plumbing: closed sketches re-solve headlessly after
// a parameter edit; the open one refreshes its live dim values itself.
store.headlessSolve = solveSketchFeature;
store.healthSolve = solveSketchFeature;
store.openSketchId = () => sketch.openDocId;
store.onParamsApplied = () => sketch.syncParamValues();
// projection refresh entries for the OPEN sketch bypass the doc (the session
// owns it) and patch the live entities instead
store.onProjectionsApplied = (updates) => sketch.syncProjectedCurves(updates);
// a dimension of the OPEN sketch edited in the inspector goes to the live
// session too — the doc copy is the one finish() overwrites
store.onSketchDimEdit = (_sketchId, entityId, field, mm) => sketch.applyDimensionEdit(entityId, field, mm);
// Fires from three paths now — a parameter change, a projection refresh, and a
// dimension typed in the inspector — so it must not name any one of them.
store.onParamSolveIssue = (id) =>
  toast(t("status.sketchUnsatisfied", { id }));
// Sidecar owns fonts: glyph outlines arrive async via tessellateText; repaint the
// right surface (active sketch or committed overlay) when they land.
setTextBackend(geometry, () => {
  if (sketch.active) sketch.redraw();
  else overlay.update(store.document);
});
const extrude = new ExtrudeTool(viewport, overlay, store);
const edgeFeature = new EdgeFeatureTool(viewport, store);
const pressPull = new PressPullTool(viewport, store, overlay);
const faceOffset = new FaceOffsetTool(viewport, store);
const loftTool = new LoftTool(viewport, overlay, store);
const moveTool = new MoveTool(viewport, store);
const measure = new MeasureTool(viewport, store);
const section = new SectionTool(viewport);
const planeOffset = new PlaneOffsetTool(viewport, store);
const textureTool = new TextureTool(viewport, store);
const textOnFaceTool = new TextOnFaceTool(viewport, store, geometry);
const threadTool = new ThreadTool(viewport, store);
const splitTool = new SplitTool({
  viewport,
  store,
  // `tree` is declared further down; these run only once the tool starts.
  setTreePick: (fn) => { tree.pickHook = fn; },
  datumPlane: (id) => {
    const f = store.document.features.find((x) => x.id === id);
    return f?.type === "datumPlane" ? datumPlaneDef(f) : null;
  },
  datumName: (id) => {
    const datums = store.document.features.filter((x) => x.type === "datumPlane");
    const i = datums.findIndex((x) => x.id === id);
    return (datums[i] as { name?: string } | undefined)?.name || t("common.planeName", { n: i + 1 });
  },
});

// Debug handles for console + headless frontend-logic tests. Gated to DEV so
// they're absent from production bundles — a post-XSS attacker shouldn't be
// handed the live store/geometry API for free (the vite dev server is DEV, so
// the localhost:5173 test workflow keeps them).
if (import.meta.env.DEV) {
  (window as any).viewport = viewport;
  (window as any).store = store;
  (window as any).geometry = geometry;
  (window as any).sketch = sketch;
  (window as any).overlay = overlay;
  (window as any).extrude = extrude;
  (window as any).edgeFeature = edgeFeature;
  (window as any).pressPull = pressPull;
  (window as any).textureTool = textureTool;
  (window as any).textOnFaceTool = textOnFaceTool;
  (window as any).threadTool = threadTool;
  (window as any).splitTool = splitTool;
  (window as any).solveSketch = solveSketch;
}
// Warm up the constraint solver WASM. Deliberately ignores failure: initSolver
// resolves false rather than rejecting, so a runtime that cannot compile the
// module no longer greets the user with a nameless "Something went wrong" at
// startup (field report, 0.1.73 on Windows). The real, specific error is raised
// if and when a sketch actually needs to solve.
void initSolver().then((ok) => {
  if (!ok) crumb("[solver] constraint solver unavailable — sketching without constraints");
});

// --- 3D mouse (SpaceMouse): navigate the camera + map buttons (desktop app) ---
(window as any).spaceMouseConfig = setSpaceMouseConfig; // live-tune from devtools
// What an AI agent reaches the document through (src/agent/bridge.ts): the
// same object for the Tauri broker and the DEV test handle below, so the two
// run the same code. toolBusy by reference only: it reads tool state declared
// further down, so calling it here, during boot, would hit that state's
// temporal dead zone.
const agentDeps: BridgeDeps = {
  store,
  geometry,
  toolBusy,
  busyTool,
  writesAvailable: AGENT_WRITES_AVAILABLE,
  view: { show: (faces, edges, frame) => viewport.showAgentRefs(faces, edges, frame) },
  // never a native dialog: no one is guaranteed to be there to dismiss it
  files: {
    save: () => saveToCurrentPath(store),
    export: (path, fmt, opts) => exportVisibleTo(store, geometry, path, fmt, opts),
  },
  ...("__TAURI_INTERNALS__" in window ? { audit: tauriAuditSink(), stopBroker: () => invoke<void>("agent_stop") } : {}),
};
const agent = agentState(agentDeps);
new AgentChips(document.getElementById("viewport")!, {
  sessions: agent.sessions,
  approvals: agent.approvals,
  stop: () => agent.stop(),
  notify: (message, kind) => void toast(message, { kind }),
});

// DEV-only handle for driving the app from outside (demo capture, e2e). Never
// present in a production bundle — Vite drops the branch at build time.
if (import.meta.env.DEV) {
  (window as any).__sindri = { store, viewport, sketch, handleAction, extrude, overlay, toolBusy, splitTool,
    get canvasTool() { return canvasTool; },
    // canvases as drawn (plane, world corners, opacity, locked...): see CanvasTool.debugState
    canvases: () => canvasTool?.debugState() ?? [],
    canvasPixelToWorld: (id: string, px: number, py: number) => canvasTool?.pixelToWorld(id, px, py) ?? null,
    canvasPixelToScreen: (id: string, px: number, py: number) => canvasTool?.pixelToScreen(id, px, py) ?? null,
    busyWhy: () => ({ sketch: sketch.active, extrude: extrude.active, edgeFeature: edgeFeature.active,
      pressPull: pressPull.active, faceOffset: faceOffset.active, loft: loftTool.active,
      planeOffset: planeOffset.active, move: moveTool.active, measure: measure.active,
      section: section.active, texture: textureTool.active, textOnFace: textOnFaceTool.active, thread: threadTool.active, split: splitTool.active, planePick, choice: isChoiceOpen(),
      canvas: canvasTool?.active ?? false }),
    // the agent bridge, entered exactly where the broker's event enters it
    agent: {
      call: (tool: string, params: Record<string, unknown> = {}, opts: { writes?: boolean; client?: string } = {}) =>
        answer(tool, params, agentDeps, { writes: opts.writes === true, client: opts.client ?? "e2e" }),
      state: agent,
    } };
}
void initSpaceMouse(viewport, (pressed) => {
  if (pressed & 1) viewport.fitView(); // button 1 → Fit
  else if (pressed & 2) viewport.setStandardView("iso"); // button 2 → Home/ISO
});
// The device is PRESENT but the OS won't let us open it — on Linux that means the
// hidraw udev rule is missing (packaged installs ship it; AppImage can't), or
// spacenavd/the 3Dconnexion driver is holding it. Without this the reader failed
// into stderr and retried forever, so a plugged-in SpaceMouse just did nothing
// with no way to find out why. Guarded to Tauri: plain `vite` has no emitter.
if ("__TAURI_INTERNALS__" in window) {
  // The read-only agent bridge. Guarded to Tauri for the same reason as the
  // block below: plain `vite` has no broker to emit its event, and `listen()`
  // would just reject. Failure here must not take the app down — an app whose
  // agent bridge is missing is still the app.
  void installAgentBridge(agentDeps).catch((e) => {
    console.warn("agent bridge unavailable:", e);
  });

  // DEV ONLY: open a document at boot, so the agent bridge can be exercised
  // end to end without a human clicking through the file dialog.
  //
  // It exists because the alternative did not work: this machine's Wayland
  // session blocks xdotool/XTEST entirely, and WebKitGTK's remote inspector
  // exposes no HTTP or CDP surface to evaluate JS through. Without this, the
  // only end-to-end run possible was against an EMPTY document — which proves
  // the reply shapes and none of the numbers.
  //
  // Same precedent as the other DEV-only hooks here (`window.__sindri`, the
  // `?token=` query outside Tauri): gated on import.meta.env.DEV, so it is
  // stripped from every shipping build rather than merely unused in one.
  if (import.meta.env.DEV && import.meta.env.VITE_OPEN_DOC) {
    // Loads the container DIRECTLY rather than through `openDocumentAtPath`,
    // which reports every failure with `await message(...)` — a NATIVE MODAL.
    // With no human to dismiss it the promise never settles, so a failed open
    // presents as total silence: no error, no rebuild, no log line. That cost
    // three rounds of guessing before the dialog was the answer.
    //
    // AFTER geometryReady: `geometry.init()` is awaited nowhere else, and a
    // load that lands before the socket is open cannot rebuild.
    const path = import.meta.env.VITE_OPEN_DOC as string;
    const SLOT = "__devopen";
    const report = (o: unknown) =>
      void invoke("recovery_write", { slot: SLOT, json: JSON.stringify(o, null, 2) }).catch(() => {});
    void geometryReady
      .then(async () => {
        const isContainer = await invoke<boolean>("container_is_container", { path });
        const text = isContainer
          ? await invoke<string>("container_open", { path })
          : await (await import("@tauri-apps/plugin-fs")).readTextFile(path);
        store.load(text);
        // The document now IS that file, as File > Open makes it, so Save (an
        // agent's doc_save included) writes back to it.
        if (isContainer) store.markSaved(path);
        // Cleared on success, NOT left behind. `recovery_list` is slot-agnostic
        // and `checkRecovery` offers the newest slot unconditionally, so a
        // leftover file here would greet the next launch with "Recover unsaved
        // work?" pointing at a JSON status report that is not a document.
        await invoke("recovery_clear", { slot: SLOT }).catch(() => {});
      })
      .catch((e) => {
        const detail = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
        crumb(`[dev] VITE_OPEN_DOC failed: ${detail}`);
        report({ ok: false, detail });
      });
  }

  void listen<{ name: string; detail: string }>("spacemouse:blocked", (e) => {
    console.warn("SpaceMouse blocked:", e.payload.detail);
    toast(
      t("status.spaceMouseBlocked", { name: e.payload.name }),
      { kind: "error", timeout: 15000 },
    );
  });

  // The HID inventory, recorded SILENTLY — never a toast. Most users own no 3D
  // mouse, so "no device" must stay quiet; but that silence is exactly why a
  // tester whose hardware differs from ours filed a bug report with no trace of
  // the SpaceMouse in it. Chunked because a crumb is capped at 300 chars, and
  // sticky so twenty later toasts can't evict it.
  let recorded = ""; // the listener and the pull below can both deliver the same one
  const recordInventory = (payload: Inventory) => {
    const { picked, seen, note } = payload;
    // What 3D Mouse Settings says at the top: without it a user with no device,
    // or one the OS won't let us open, got a test cube that never moved and no
    // reason why (882cf869). Set before the duplicate check below, which is
    // about the sticky facts and does not look at these two fields.
    setSpaceMouseDevice({ product: payload.product ?? null, unreadable: payload.unreadable ?? null });
    const fingerprint = `${picked}|${note}|${seen.join(",")}`;
    if (fingerprint === recorded) return;
    recorded = fingerprint;
    stickyFact(`[spacemouse] picked ${picked ?? "nothing"} — of ${seen.length} HID interfaces:`);
    if (note) stickyFact(`[spacemouse] ${note}`);
    const PER_LINE = 3;
    const MAX_LINES = 8;
    const shown = Math.min(seen.length, PER_LINE * MAX_LINES);
    // The three spaces mark the list: tinkeratlas.rs (HID_LIST_PREFIX) cuts these
    // lines before any other fact when a report runs out of room.
    for (let i = 0; i < shown; i += PER_LINE) {
      stickyFact(`[spacemouse]   ${seen.slice(i, i + PER_LINE).join(" | ")}`);
    }
    if (seen.length > shown) stickyFact(`[spacemouse]   +${seen.length - shown} more`);
  };

  // `product` and `unreadable` are for the status line in 3D Mouse Settings.
  type Inventory = {
    picked: string | null;
    seen: string[];
    note?: string | null;
    product?: string | null;
    unreadable?: string | null;
  };

  // Listen FIRST, then ask — and only once the listener is actually live.
  //
  // The reader thread runs from Tauri's setup and publishes within milliseconds
  // of launch, long before this file has run, and Tauri does not replay an event
  // to a listener that registers afterwards. The listener alone therefore missed
  // the inventory on every normal start, which is why the MX Anywhere 3s report
  // (0.1.85) carried no [spacemouse] crumb at all and could not be told apart
  // from an unrelated stuck-orbit bug. The pull covers anything published before
  // we were listening; the listener covers everything after. Chaining them means
  // nothing can slip through the gap between the two.
  void listen<Inventory>("spacemouse:devices", (e) => recordInventory(e.payload))
    .then(() => invoke<Inventory | null>("spacemouse_inventory"))
    .then((inv) => {
      if (inv) recordInventory(inv);
    })
    .catch(() => {
      /* no reader on this platform — nothing to record */
    });
}

// --- UI ---
const ribbon = new Ribbon(document.getElementById("ribbon")!);
ribbon.onAction = handleAction;

// The armed tool's icon, trailing the pointer over the canvas (issue #17). On
// document.body rather than #viewport: it positions itself in device coordinates,
// so it must not inherit a positioned ancestor's origin. Lives for the life of
// the window — nothing here unmounts it.
const toolCursor = mountToolCursor(document.body, canvas);

// The command palette: S (the rebindable g.palette entry, GH #77) or Cmd/Ctrl-K
// search and run any command. S opens it at the pointer, as the request asked
// ("a small search bar floating near the cursor"); Ctrl+K keeps the centred
// card, since it is pressed from anywhere, menus included.
const cmdk = new CommandPalette(handleAction);
let lastPointer: { x: number; y: number } | undefined;
window.addEventListener("pointermove", (e) => { lastPointer = { x: e.clientX, y: e.clientY }; }, { passive: true });
window.addEventListener("keydown", (e) => {
  if (isImeComposing(e)) return; // the IME owns this keystroke
  if ((e.ctrlKey || e.metaKey) && (e.key === "k" || e.key === "K")) {
    e.preventDefault();
    cmdk.toggle(sketch.active ? "sketch" : "model");
  }
});
const palette = new SketchPalette(document.getElementById("palette")!);
const timeline = new Timeline(document.getElementById("timeline")!, store);
const tree = new BrowserTree(document.getElementById("browser")!, store);
// same DEV-only debug handle as the block above (declared later than those, so
// exposed here): lets a perf harness time a tree render directly.
if (import.meta.env.DEV) (window as any).tree = tree;
const inspector = new Inspector(document.getElementById("inspector")!, store);
// The parameters panel and the sketcher, both ways (report 9e9ae278): while a
// sketch is open the panel lists ITS dimensions and edits them through the
// session; pointing at a row lights up what it measures, and selecting on the
// canvas marks the rows. A closed sketch's row lights up on its own plane.
inspector.liveSketch = () => {
  const v = sketch.panelDims();
  return v && {
    ...v,
    selected: sketch.selectedIds,
    binding: sketch.panelBindings(),
    commit: (row, raw) => sketch.commitPanelDim(row, raw),
    rename: (row, name) => sketch.namePanelDim(row, name),
  };
};
inspector.onDimHover = (sketchId, row) => {
  if (sketch.active) {
    sketch.highlightPanelDim(row);
    return;
  }
  if (row && sketchId) overlay.linkSketchEntities(store.document, sketchId, row.entities, EDGE_HOVER);
  else overlay.setLinkHighlight([]);
  viewport.requestRender();
};
sketch.onDimsChanged = () => inspector.sketchChanged();
sketch.onSelectionChange = () => inspector.sketchSelectionChanged(sketch.selectedIds);
// On-canvas dimension boxes and tool panels accept expressions (`31.53+2*1.62`,
// `wall*2`), so they need the document's parameters to resolve names.
setFieldParams(() => store.document.parameters);

// WebKitGTK quirk: wheel events over overflow panels don't reliably reach the
// native scroller (GTK kinetic scrolling eats them — measured fine in Chromium,
// dead in the webview), so drive the panel scroll explicitly. deltaMode-
// normalized like the viewport's zoom wheel.
for (const id of ["browser", "inspector"]) {
  const el = document.getElementById(id)!;
  el.addEventListener(
    "wheel",
    (e) => {
      if (el.scrollHeight <= el.clientHeight) return;
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 100 : 1;
      el.scrollTop += e.deltaY * unit;
      e.preventDefault();
    },
    { passive: false },
  );
}

// --- File menu + document-name titlebar ---
async function newDocument() {
  // Was a binary native `ask` ("discard?") with no way to save first, and it
  // left the autosave slot behind — see confirmDiscardChanges (#20).
  if (!(await confirmDiscardChanges(store, t("file.close.confirmNew")))) return;
  if (sketch.active) sketch.cancel();
  store.newDocument();
  viewport.resetView(); // a new document starts at the home view, not wherever the last one ended
}
// Open must exit an active sketch first — else the in-progress sketch's curves
// orphan on screen (loading the new doc doesn't touch the active-sketch overlay).
async function openDoc() {
  // Open had NO unsaved-changes guard at all: it replaced the document in
  // place, and the abandoned autosave then offered itself back on next launch.
  // The guard runs once a DOCUMENT is picked: a STEP or mesh picked here is
  // added to this document, so there is nothing to save first (see openDocument).
  await openDocument(store, geometry, async () => {
    if (!(await confirmDiscardChanges(store, t("file.close.confirmOpen")))) return false;
    if (sketch.active) sketch.cancel();
    return true;
  });
}
/** File ▸ Close: hand back an empty document, after offering to save. The
 *  thing Doug asked for by name — a deliberate end to a model, so the next
 *  launch has nothing to recover. */
async function closeDoc() {
  if (!(await confirmDiscardChanges(store, t("file.close.confirmClose")))) return;
  if (sketch.active) sketch.cancel();
  await clearRecovery(store.filePath); // a closed document is not a crashed one
  store.newDocument();
  viewport.resetView();
}
/** Insert ▸ Part from File, from the ribbon, the command palette and the File
 *  menu. Refused while a tool is open, as the tools refuse each other: the open
 *  tool took its feature id when it started (store.nextId), so a part added
 *  under it got the same id, and the tool's commit then put a second feature
 *  with that id in the document. */
function insertPart() {
  if (toolBusy()) { setStatus(TOOL_BUSY_MESSAGE, ""); return; }
  void insertPartFromFile(store, geometry);
}
const spaceMouseSettings = new SpaceMouseSettings();
// Right after the spacer, not at the row's end: the spacer is the only thing
// that gives up width when the pill appears, so nothing else in the bar moves.
const funding = new FundingSupport();
document.querySelector("#titlebar .spacer")?.after(funding.pill);
const welcome = new WelcomeScreen({
  onNew: () => void newDocument(),
  onOpen: () => void openDoc(),
  // The same guard as openDoc, in the same order: ask first, and only then
  // drop an open sketch (cancel() does not commit it).
  onOpenPath: (path) =>
    openDocumentAtPath(store, path, geometry, async () => {
      if (!(await confirmDiscardChanges(store, t("file.close.confirmOpen")))) return false;
      if (sketch.active) sketch.cancel();
      return true;
    }),
  onSignIn: () => void openSignInDialog(),
  onSignOut: () => void signOutFlow(),
});
// Locale plumbing: <html lang> for CSS :lang() and font fallback, and the
// pointer tracker the bug reporter's "translation issue" category reads.
applyDocumentLang();
onLocaleChange(() => applyDocumentLang());
trackHoveredKey();
const menubar = new Menubar(document.getElementById("menubar")!, [
  {
    label: t("menu.file.title"),
    items: [
      { label: t("menu.file.new"), shortcut: "Ctrl+N", onClick: () => void newDocument() },
      { label: t("menu.file.open"), shortcut: "Ctrl+O", onClick: () => void openDoc() },
      { label: t("menu.file.close"), shortcut: "Ctrl+W", onClick: () => void closeDoc() },
      { separator: true, label: "" },
      { label: t("menu.file.importMesh"), onClick: () => void importModel(store, geometry) },
      { label: t("menu.file.insertPart"), onClick: () => insertPart() },
      { label: t("menu.file.insertCanvas"), onClick: () => handleAction("insert-canvas") },
      { separator: true, label: "" },
      { label: t("menu.file.save"), shortcut: "Ctrl+S", onClick: () => void saveDocument(store) },
      { label: t("menu.file.saveAs"), shortcut: "Ctrl+Shift+S", onClick: () => void saveDocumentAs(store) },
      { separator: true, label: "" },
      { label: t("menu.file.export"), shortcut: "Ctrl+E", onClick: () => void exportModel(store, geometry) },
      { label: t("menu.file.exportPrint"), onClick: () => void exportPrintProject(store, geometry) },
      { label: t("menu.file.saveImage"), onClick: () => handleAction("save-image") },
      { separator: true, label: "" },
      { label: t("menu.file.openInOrca"), onClick: () => void openInOrca(store, geometry) },
      { label: t("menu.file.sendToPrinter"), onClick: () => void sendToPrinter(store, geometry) },
      { label: t("menu.file.camera"), onClick: () => void panels.showCameraPanel(activePrinterId()) },
    ],
  },
  {
    label: t("menu.edit.title"),
    items: [
      { label: t("menu.edit.undo"), shortcut: "Ctrl+Z", disabled: () => !(sketch.active ? sketch.canUndoSketch : store.canUndo), onClick: () => doUndo() },
      { label: t("menu.edit.redo"), shortcut: "Ctrl+Y", disabled: () => !(sketch.active ? sketch.canRedoSketch : store.canRedo), onClick: () => doRedo() },
      { separator: true, label: "" },
      {
        label: t("common.delete"),
        shortcut: "Del",
        disabled: () => !selectedFeature,
        onClick: () => {
          if (refuseHistoryChange()) return;
          if (deleteSelectedFace()) return;
          if (selectedFeature) void deleteFeature(selectedFeature);
        },
      },
      {
        label: t("menu.edit.suppress"),
        disabled: () => !selectedFeature,
        onClick: () => { if (selectedFeature && !refuseHistoryChange()) store.toggleSuppress(selectedFeature); },
      },
      { separator: true, label: "" },
      { label: t("settings.menuItem"), onClick: () => openLanguageSettings({ isDirty: () => store.dirty, agentWrites: AGENT_WRITES_AVAILABLE, onAgentWrites: (on) => { if (!on) agent.writesTurnedOff(); } }) },
    ],
  },
  {
    label: t("menu.view.title"),
    items: [
      { label: t("menu.view.sidePanels"), checked: () => !panelsHidden, onClick: () => handleAction("toggle-panels") },
      { label: t("menu.view.groundGrid"), checked: () => viewport.groundGridOn, onClick: () => handleAction("toggle-ground-grid") },
      { label: t("menu.view.printColors"), checked: () => printColorsView(), onClick: () => handleAction("toggle-print-colors") },
      { separator: true, label: "" },
      // What the middle mouse button does (GitHub #76). Alt+left-drag follows it.
      { label: t("menu.view.mouse.middleOrbits"), checked: () => viewport.mouseLayout() === "middleOrbits", onClick: () => viewport.setMouseLayout("middleOrbits") },
      { label: t("menu.view.mouse.middlePans"), checked: () => viewport.mouseLayout() === "middlePans", onClick: () => viewport.setMouseLayout("middlePans") },
      { separator: true, label: "" },
      { label: t("menu.view.spaceMouseObject"), checked: () => getSpaceMouseMode() === "object", onClick: () => setSpaceMouseMode("object") },
      { label: t("menu.view.spaceMouseCamera"), checked: () => getSpaceMouseMode() === "camera", onClick: () => setSpaceMouseMode("camera") },
      { separator: true, label: "" },
      { label: t("menu.view.spaceMouseSettings"), onClick: () => spaceMouseSettings.open() },
      // Graphics troubleshooting (viewport/gpuQuirks.ts): each avoids one part of
      // GL a driver may get wrong. They apply from the next start.
      { separator: true, label: "" },
      ...COMPAT_SWITCHES.map((sw) => ({
        label: t(`menu.view.gfx.${sw}`),
        checked: () => compatSwitches().has(sw),
        onClick: () => {
          setCompatSwitch(sw, !compatSwitches().has(sw));
          toast(t("menu.view.gfx.restart"), { kind: "info" });
        },
      })),
    ],
  },
  {
    label: t("menu.tinkeratlas.title"),
    items: [
      { label: t("menu.tinkeratlas.welcome"), onClick: () => welcome.open() },
      { separator: true, label: "" },
      { label: t("menu.tinkeratlas.publish"), onClick: () => void publishToTinkerAtlas(store, geometry, viewport) },
      { separator: true, label: "" },
      { label: t("menu.tinkeratlas.signIn"), disabled: () => !!currentAccount(), onClick: () => void openSignInDialog() },
      { label: t("menu.tinkeratlas.signOut"), disabled: () => !currentAccount(), onClick: () => void signOutFlow() },
    ],
  },
  {
    label: t("menu.help.title"),
    items: [
      { label: t("menu.help.shortcuts"), shortcut: "?", onClick: () => toggleShortcutHUD() },
      { label: t("menu.help.customizeShortcuts"), onClick: () => openShortcutSettings() },
      { separator: true, label: "" },
      // A tester asked for "a reference manual or other description of each
      // operation". Eight tutorial videos and a README already existed and
      // nothing in the app linked to either, so Help offered no help at all.
      { label: t("menu.help.tutorials", { count: 8 }), onClick: () => void openHelp(TUTORIALS_URL) },
      { label: t("menu.help.guide"), onClick: () => void openHelp(GUIDE_URL) },
      { label: t("menu.help.support"), onClick: () => funding.openPanel() },
      { separator: true, label: "" },
      { label: t("menu.help.checkUpdates"), onClick: () => void checkForUpdates(true) },
      { label: t("menu.help.about"), onClick: () => void showAbout() },
    ],
  },
]);

// warm the TinkerAtlas identity cache from disk (offline-safe), then show the
// welcome screen unless the user turned it off (its footer checkbox).
void warmAccount();
// before the welcome screen, so its card shows the cached goal straight away
startFundingUpdates();
if (welcomeOnStartup()) welcome.open();
scheduleStartupUpdateCheck();

const docnameEl = document.getElementById("docname")!;
// mouse-visible undo/redo (Ctrl+Z was the ONLY way before — invisible affordance)
// Undo/redo routing: while a sketch is OPEN its geometry lives in SketchMode and
// is not in the document yet, so store.undo() can only reach the whole sketch —
// which is why Ctrl+Z used to vaporise it. Hand the request to the sketch, which
// swallows it whenever it is active (an empty sketch history says so rather than
// falling through and eating the sketch).
// The canvas editor first: with changes not yet OK'd, Ctrl+Z puts its draft
// back and stops (canvasTool.undoDraft); otherwise it closes like any tool.
function doUndo() { if (canvasTool?.undoDraft()) return; cancelModelingTool(); if (!sketch.undoEdit()) store.undo(); }
function doRedo() { cancelModelingTool(); if (!sketch.redoEdit()) store.redo(); }

/** Close any modal 3D tool before an app-level undo/redo.
 *
 *  A live tool holds an UN-COMMITTED feature in the document (setPreview /
 *  setEditPreview) and keeps pushing it every frame, so undoing underneath it
 *  rewrites the history that preview sits on and the tool's next push simply
 *  re-applies itself over the result. Cancelling first makes Ctrl+Z mean the
 *  one thing it can safely mean while a tool is open. Sketch mode is NOT in
 *  here: it owns its own undo stack and doUndo routes to it above. */
function cancelModelingTool() {
  if (extrude.active) extrude.cancel();
  if (edgeFeature.active) edgeFeature.cancel();
  if (pressPull.active) pressPull.cancel();
  if (faceOffset.active) faceOffset.cancel();
  if (loftTool.active) loftTool.cancel();
  if (planeOffset.active) planeOffset.cancel();
  if (moveTool.active) moveTool.cancel();
  if (textureTool.active) textureTool.cancel();
  if (textOnFaceTool.active) textOnFaceTool.cancel();
  if (threadTool.active) threadTool.cancel();
  if (splitTool.active) splitTool.cancel();
  // its draft was never committed; an undo underneath it would otherwise leave
  // it to be patched back over the result on OK
  if (canvasTool?.active) canvasTool.cancel();
}

const undoBtn = document.getElementById("undo-btn") as HTMLButtonElement;
const redoBtn = document.getElementById("redo-btn") as HTMLButtonElement;
undoBtn.addEventListener("click", () => doUndo());
redoBtn.addEventListener("click", () => doRedo());
/** Enabled state for the title-bar undo/redo buttons.
 *
 *  It must ask the SKETCH when one is open, for the same reason doUndo does:
 *  in-sketch geometry is not in the document, so `store.canUndo` knows nothing
 *  about it. Reading the store alone left both buttons greyed out for the whole
 *  time a sketch was open — on a fresh document, permanently — so the only
 *  visible undo affordance was dead exactly where the in-sketch history had just
 *  been built to make it work. Ctrl+Z still worked, which is why this reads as
 *  "undo is gone" rather than "undo is broken".
 *
 *  The Edit menu (see the Menubar above) already asked the right question. This
 *  is the same expression; the two must not answer differently. */
function refreshUndoButtons() {
  undoBtn.disabled = !(sketch.active ? sketch.canUndoSketch : store.canUndo);
  redoBtn.disabled = !(sketch.active ? sketch.canRedoSketch : store.canRedo);
  // An agent's step says whose it is and what it was ("Undo Claude Code: add
  // lid"), so the user knows what Ctrl+Z will take back.
  const next = sketch.active ? null : store.peekUndo();
  undoBtn.title = next?.actor.startsWith("agent:") && next.label !== null
    ? t("chrome.undoAgentTitle", { client: next.actor.slice("agent:".length), label: next.label })
    : t("chrome.undoTitle");
}
store.onDocChange(() => {
  refreshUndoButtons();
  // an agent's request is about the document as it was asked: once that
  // moves, its approval chip goes
  agent.approvals.sweep();
});
store.onMeta(() => {
  docnameEl.textContent = (store.dirty ? "● " : "") + store.fileName;
  docnameEl.title = store.fileName; // a long name is cut short in the bar
  docnameEl.classList.toggle("dirty", store.dirty);
});

let selectedFeature: string | null = null;
// Which selected feature is only selected because a face of it was clicked
// (faceOwnerSelection.ts): that one goes when the face does.
const faceOwner = new FaceOwnerSelection();
function selectFeature(id: string | null) {
  faceOwner.forget();
  selectedFeature = id;
  timeline.select(id);
  tree.select(id);
  inspector.select(id);
  viewport.highlightDatum(id); // brighten the matching construction plane (if any)
}
/** A failure or warning toast's Show: select the feature, which puts its
 *  failure in the Inspector as text you can select and copy, and bring its
 *  chip into view with a flash. Selecting alone changed nothing on screen for a
 *  feature the commit had already selected, so Show looked dead (4875dacc). */
function showFeature(id: string) {
  selectFeature(id);
  timeline.reveal(id);
}
timeline.onSelect = selectFeature;
timeline.onEdit = (id) => editFeature(id);
// Read the diagnostics off the LATEST build each time rather than caching: the
// menu opens long after the build, and a feature repaired in between must stop
// offering the repair.
timeline.canRepick = (id) => !!repairableDiagFor(store.buildState.result?.diagnostics, id);
timeline.onRepick = (id) => {
  const repairable = repairableDiagFor(store.buildState.result?.diagnostics, id);
  if (repairable?.at) starters.repickReference(id, repairable.at);
};
tree.onSelect = selectFeature;
// clicking a construction plane in the viewport selects it (so it can be cut by)
viewport.onPickDatum = (id) => selectFeature(id);

// Click a model FACE → select the feature that created it, so Del deletes that
// feature (and the timeline/params show which one owns the face). Provenance is the
// per-face `faceOwners` the sidecar attaches to each body in the build result.
function featureForFace(faceId: number): string | null {
  for (const b of store.buildState.result?.bodies ?? []) {
    if (faceId >= b.faceStart && faceId < b.faceStart + b.faceCount) {
      return b.faceOwners?.[faceId - b.faceStart] ?? null;
    }
  }
  return null;
}
viewport.onHit = (hit) => {
  if (toolBusy()) return;
  if (hit?.kind === "face") {
    const owner = featureForFace(hit.faceId);
    if (owner) {
      selectFeature(owner); // show which feature this face came from
      faceOwner.note(owner);
    }
    setPrompt(t("status.faceHit"));
  }
};
// The eye hid a body with selected faces on it. The faces are out of the
// selection (Viewport.setModel); the feature a click on one of them selected
// goes too, or Delete would remove it on the body that was just hidden.
viewport.onSelectionHidden = (faceIds) => {
  if (faceOwner.afterHide(selectedFeature, faceIds.map(featureForFace))) selectFeature(null);
};

// Remove the currently-selected face(s) and heal the solid (defeature). Returns
// false when no face is selected (so the caller can fall back to feature-delete).
function deleteSelectedFace(): boolean {
  // One feature removes faces of one body (oneBodyFaces.ts says what it left).
  const fsel = takeOneBodyFaces(viewport, t("tool.deleteFace"));
  if (!fsel) return false;
  const id = store.nextId();
  store.addFeature({
    id,
    type: "deleteFace",
    face: fsel.selectors.length === 1 ? fsel.selectors[0] : fsel.selectors,
    ...(fsel.bodyId ? { body: fsel.bodyId } : {}),
  } as Feature);
  // The user's own commit, so a face that will not heal says so until it is
  // dismissed. NOT selected while it works: a second Delete would then take
  // this step back out instead of doing nothing.
  noteCommitted(id);
  viewport.clearSelection();
  // Nor is the feature the face click selected left selected: the face is
  // used up, and a second Delete (or the key repeating) removed that whole
  // feature. After a selection over two bodies it was a feature of the body
  // whose face had just been left out.
  if (faceOwner.afterDeleteFace(selectedFeature)) selectFeature(null);
  setStatus(t("status.deletingFace"), ""); // real outcome (healed, or an error) comes from the rebuild
  setPrompt(null);
  return true;
}

// Offset Face / Thicken: one interactive tool for both (pick face → scrub along
// its normal → commit), with a real sidecar preview since neither can be faked
// client-side.
function startFaceOffset(mode: "offsetFace" | "thicken") {
  // Speaks, like every starter in featureStarters.ts: these two are ribbon
  // buttons two lines away from Shell in the same group, and a silent refusal
  // here is the same dead click the toolBusy() outage produced everywhere else.
  if (toolBusy()) { setStatus(TOOL_BUSY_MESSAGE, ""); return; }
  if (!hasBody()) {
    setStatus(t("status.needBody.generic"), "");
    return;
  }
  // A create path, shaped like featureStarters' `created` and
  // `clearSelectionForCreate`: the inspector stops showing the last feature
  // once the tool runs, and is drawn again (unlocked) when it ends either way.
  faceOffset.start(mode, (id) => {
    if (id) selectFeature(id);
    else inspector.refresh();
  });
  selectFeature(null);
}

// The tools that make or re-open a FEATURE. While one runs, the inspector is
// read-only (Inspector.lockReason). Sketch mode is not one of them: the
// inspector edits the OPEN sketch's dimensions through the session on purpose
// (store.onSketchDimEdit). Neither are Measure and Section, which write nothing.
function featureToolActive(): boolean {
  return extrude.active || edgeFeature.active || pressPull.active || faceOffset.active || loftTool.active || planeOffset.active || moveTool.active || textureTool.active || textOnFaceTool.active || threadTool.active || splitTool.active || planePick || (canvasTool?.active ?? false);
}

// Guard predicates checked at the top of every start* tool + interactive helper:
// they can't fire mid-sketch / mid-drag.
function toolBusy(): boolean {
  return sketch.active || featureToolActive() || measure.active || section.active || isChoiceOpen();
}
/** What toolBusy() is true about, in a word an agent can act on ("sketch",
 *  "dialog"), or null. Only for saying so: toolBusy decides. */
function busyTool(): string | null {
  // i18n-ignore-start these words are read by an agent over MCP, never shown
  const open: [boolean, string][] = [
    [sketch.active, "sketch"], [extrude.active, "extrude"], [edgeFeature.active, edgeFeature.toolKind === "sweep" ? "sweep path" : "fillet or chamfer"],
    [pressPull.active, "press/pull"], [faceOffset.active, "offset face"], [loftTool.active, "loft"],
    [planeOffset.active, "offset plane"], [moveTool.active, "move"], [textureTool.active, "texture"],
    [textOnFaceTool.active, "text"], [threadTool.active, "thread"], [splitTool.active, "split"],
    [canvasTool?.active ?? false, "canvas"], [planePick, "picking a plane"], [measure.active, "measure"], [section.active, "section view"],
    [isChoiceOpen(), openModalName() || "a dialog"],
  ];
  // i18n-ignore-end
  return open.find(([on]) => on)?.[1] ?? null;
}
// True when the current rebuild produced a solid body (something to modify).
function hasBody(): boolean {
  return (store.buildState.result?.mesh.positions.length ?? 0) > 0;
}

// --- interactive plane pick (base plane quad or a planar body face) ---
let planePick = false;
// The canvas tool (reference images). A `let` up here, assigned once the
// starters exist, for the reason the comment below gives about planePick:
// featureToolActive() reads it inside renders that can run before then.
let canvasTool: CanvasTool | null = null;

// Wired HERE, below planePick, and not where the inspector is constructed:
// lockReason runs inside every render, and featureToolActive() reads planePick,
// so a render reaching it any earlier would hit planePick's temporal dead zone.
inspector.lockReason = () => (featureToolActive() ? t("inspector.lockedDuringTool") : null);

// The timeline, the Browser's Delete and the Edit menu's Delete and Suppress.
// Deleting the sketch or feature being edited made Finish or OK drop the whole
// edit without a word. Unlike the inspector, an open sketch locks these too.
function historyLock(): string | null {
  if (sketch.active) return t("timeline.lockedDuringSketch");
  return featureToolActive() ? TOOL_BUSY_MESSAGE : null;
}
function refuseHistoryChange(): boolean {
  const why = historyLock();
  if (why) setStatus(why, "");
  return why !== null;
}
/** Every Delete of a feature the user presses: a sketch other features are made
 *  from is asked about first, by name (ui/deleteFeature.ts). */
async function deleteFeature(id: string): Promise<void> {
  if (!(await confirmDeleteFeature(store, id))) return;
  // the question was on screen for a while: the document may have moved on
  if (!store.document.features.some((f) => f.id === id) || refuseHistoryChange()) return;
  store.removeFeature(id);
  if (selectedFeature === id) selectFeature(null);
}
timeline.onDelete = (id) => void deleteFeature(id);
timeline.lockReason = tree.lockReason = historyLock;
timeline.onLocked = tree.onLocked = (why) => setStatus(why, "");

// "Repeat <last command>" (Onshape-style): the empty-space menu re-runs the last
// real command. Navigation / view / file actions aren't commands you repeat, so
// they don't overwrite it.
const NON_REPEATABLE = new Set([
  "new", "open", "save", "saveas", "export", "import",
  "print-export", "print-orca", "print-send", "welcome", "ta-publish",
  "undo", "redo", "compute-all", "shortcut-help", "finish", "cancel-sketch", "palette",
  "sketch-copy", "sketch-cut", "sketch-paste",
  "select", // a mode switch, not a command — "Repeat Select" would be nonsense
  "fit", "iso", "top", "front", "right", "persp",
  "selmode", "selmode-faces", "selmode-bodies",
  "hide-selected", "show-all-bodies", "toggle-panels",
  "save-image", "toggle-ground-grid",
]);
let lastAction: string | null = null;
// Side-panel visibility (View > Side Panels): session-only, not persisted —
// resets to shown on every launch.
let panelsHidden = false;

const starters = createFeatureStarters({
  store,
  viewport,
  overlay,
  sketch,
  extrude,
  edgeFeature,
  pressPull,
  loftTool,
  moveTool,
  planeOffset,
  texture: textureTool,
  textOnFace: textOnFaceTool,
  thread: threadTool,
  split: splitTool,
  canvas,
  toolBusy,
  hasBody,
  setStatus,
  selectFeature,
  refreshInspector: () => inspector.refresh(),
  focusInspector: () => inspector.focusEditor(),
  noteCommitted,
  isSketchConsumed,
  getSelectedFeature: () => selectedFeature,
  // a pick is a tool too (featureToolActive), so the inspector follows it
  setPlanePick: (v) => {
    planePick = v;
    inspector.refresh();
  },
});

canvasTool = new CanvasTool({
  store,
  viewport,
  geometry,
  pickPlane: starters.pickCanvasPlane,
  busy: toolBusy,
  refuse: () => setStatus(TOOL_BUSY_MESSAGE, ""),
});
{
  const ct = canvasTool;
  tree.onEditCanvas = (id) => ct.edit(id);
  tree.onToggleCanvas = (id) => ct.setHidden(id, !store.canvas(id)?.hidden);
  tree.onLockCanvas = (id, locked) => ct.setLocked(id, locked);
  tree.onRenameCanvas = (id, name) => ct.rename(id, name);
  tree.onDeleteCanvas = (id) => ct.remove(id);
  tree.canvasProblem = (id) => ct.imageProblem(id);
  tree.editingCanvas = () => ct.editingId;
  // the tree's signature reads both, and neither is a document change: repaint
  // when the editor opens or closes and when an image turns out to be missing
  ct.onStateChange = () => tree.refresh();
  tree.canvasWarning = (id) => ct.faceProblem(id);
  // Fit frames the visible canvases too (an empty model with a canvas on it),
  // and the drawing in an open sketch, which is in no body yet
  viewport.fitExtra = () => {
    const box = sketch.drawnBox();
    const canvases = ct.layer.boundingBox();
    return canvases ? box.union(canvases) : box;
  };
}

/** A datum plane's world placement, against the LAST build's resolved planes.
 *  The rule itself lives in document/planeOf so it is testable off main.ts. */
function datumPlaneDef(f: Extract<Feature, { type: "datumPlane" }>): PlaneDef {
  return datumPlaneDefOf(f, store.buildState.result?.planes);
}

const menus = createContextMenus({
  store,
  viewport,
  sketch,
  measure,
  tree,
  timeline,
  exportBody: (id, fmt) => void exportBody(store, geometry, id, fmt),
  toolBusy,
  setStatus,
  selectFeature,
  editFeature,
  featureForFace,
  deleteSelectedFace,
  syncDatumPlanes,
  datumPlaneDef,
  handleAction,
  getLastAction: () => lastAction,
  setLastAction: (a) => { lastAction = a; },
  startSplit: starters.startSplit,
  startMirror: starters.startMirror,
  offsetPlaneFromFace: starters.offsetPlaneFromFace,
  copySketchToPlane: starters.copySketchToPlane,
  copySketch: copySketchToClipboard,
  moveSketchPlane: starters.moveSketchPlane,
  updateImport: (id) => {
    void import("./io/importUpdate").then(({ updateImportFromSource }) => updateImportFromSource(store, geometry, id));
  },
});

// ---------------------------------------------------------------------------
// Viewport right-click: context-aware menus — one provider per target (datum
// plane / edge / face / whole body / empty space), all on the shared engine in
// ui/menu.ts. The viewport owns the click-vs-pan gesture (right button is
// camera pan) and fires onContextClick only for a genuine click; toolBusy
// gates it — an active tool (or sketch mode, which has its own canvas menu)
// owns the gesture.
// ---------------------------------------------------------------------------
viewport.shouldOpenContextMenu = () => !toolBusy();
viewport.onContextClick = (x, y) => menus.openCanvasMenu(x, y);
tree.bodyMenu = (id) => menus.bodyActions(id);
tree.sketchMenu = (id) => menus.sketchActions(id);
timeline.featureMenu = (id) => menus.featureActions(id);

// A context menu holds targets captured at open time (faceId, edge line, body
// id) — a completed rebuild renumbers topology and replaces the mesh, and any
// document change can invalidate the owning feature. Dismiss rather than let a
// click act on stale targets ("Delete face" healing the WRONG face).
store.onDocChange(() => dismissContextMenu());
store.onBuild((s) => {
  if (s.result && !s.building) dismissContextMenu();
});

tree.onEditSketch = (id) => editFeature(id);
tree.onSketchOnPlane = (plane) => {
  // Answering "select a plane" from the Browser instead of the viewport: end
  // the interactive pick, or its planePick flag stays set and toolBusy() is
  // true forever, silently disabling every tool from here on.
  starters.cancelPlanePick();
  if (section.active) section.stop(true); // the cut stays, as in handleAction
  if (toolBusy()) { setStatus(TOOL_BUSY_MESSAGE, ""); return; }
  sketch.enter(plane, store);
};

// --- sketch visibility (MCAD-style: a sketch consumed by a feature hides by
// default so the solid's edges stay clear; toggle from the browser tree). The
// explicit overrides live in the store so they persist with the .sindri file. ---
function isSketchConsumed(id: string): boolean {
  return sketchConsumers(store.document.features, id).length > 0;
}
function isSketchVisible(id: string): boolean {
  if (extrude.forcedSketchId === id) return true; // being edited — regions must exist
  // Not hidden before the feature that consumes it is drawn (sketchConsumers.ts).
  // The build that draws it repaints the overlay (store.onBuild below).
  return store.sketchVisibilityOverride(id)
    ?? !hiddenAsConsumed(store.document.features, id, (f) => store.awaitsBuild(f));
}
overlay.sketchVisible = isSketchVisible;
// Face-anchored sketches draw where the LAST REBUILD put them, not where their
// cached `plane` says (document/planeOf) — otherwise the curves sit at the old
// height while the cut they drive lands at the new one.
overlay.resolvedPlanes = () => store.buildState.result?.planes;
// A region fill that changes colour has to be drawn: the viewport renders on
// demand and most of these paths (area click, Esc, sketch mode, extrude) never
// touch it otherwise, so the highlight used to wait for the next mouse move.
overlay.onRepaintNeeded = () => viewport.requestRender();
tree.isSketchVisible = isSketchVisible;
// An eye toggled while a sketch is open has to hide or show the OTHER sketches
// at once too (reports 08ee5ad1, 07aeefd2: "I cannot hide the sketches that are
// not active"). The redraw used to be skipped whenever a sketch was open.
function redrawSketchVisibility() {
  if (sketch.active) sketch.redrawCommitted();
  else overlay.update(store.document);
  viewport.requestRender(); // display-only change, no build to mark the frame dirty
}
tree.onToggleSketch = (id) => {
  store.setSketchVisibility(id, !isSketchVisible(id));
  redrawSketchVisibility();
  tree.refresh();
};
// Sketches folder-header eye toggle (hide/restore the whole group at once,
// "with memory" — the Browser itself computes and keeps the snapshot of who
// was already hidden; this just applies the batch the same way a single
// toggle does).
tree.onSetSketchesVisibility = (vis) => {
  store.setSketchesVisibility(vis);
  redrawSketchVisibility();
  tree.refresh();
};

// SOLID-mode direct selection of a visible sketch's profile AREAS (MCAD-style):
// click a shown sketch's cell to (pre)select it, then Extrude (E) uses it. Only
// fires when a sketch is visible (overlay.regions is empty otherwise), so normal
// face/body picking is untouched the rest of the time.
// A region hidden behind the body at this pixel is not drawn there, so it is not
// picked there either (regionUnderCursor): the face in front wins.
viewport.regionHoverAt = (x, y) => {
  if (sketch.active || toolBusy()) { overlay.setHoverRegion(null); return false; }
  const wr = regionUnderCursor(overlay, viewport, x, y);
  overlay.setHoverRegion(wr);
  return !!wr;
};
viewport.regionHoverClear = () => overlay.setHoverRegion(null);
viewport.regionPickAt = (x, y, additive) => {
  if (sketch.active || toolBusy()) return false;
  const wr = regionUnderCursor(overlay, viewport, x, y);
  if (!wr) return false;
  overlay.toggleRegionSelection(wr, additive);
  const n = overlay.selectedRegions().length;
  setPrompt(n ? t("status.regionsSelected", { count: n }) : null);
  return true;
};
// Esc with nothing else to let go of takes a kept section cut away, the
// keyboard's way to the chip's ×: one Esc clears a selection or closes a panel,
// the next one the cut. DECIDED in the capture phase, before a tool's own Esc
// handler can close the tool (Esc that cancels a Fillet must not take the cut
// too) and before the handlers below clear the selection; ACTED on in the
// bubble phase, so an Esc that something stopped on the way, a context menu
// closing, never gets here. Never inside a sketch (sketching inside a kept cut
// is what keeping it is for, #17), and never from a field, where Esc is the
// field's.
let escForCut = false;
/** Something on screen that this Esc closes, whose listener does not stop the
 *  key, so the capture-phase decision has to ask: a floating panel (Properties,
 *  Change Parameters, Interference, the printer camera), a menubar dropdown,
 *  the ViewCube's menu or its face pick, a dialog. Missing these took the cut
 *  with an Esc that only closed Properties. */
function escClosesSomethingElse(): boolean {
  return (
    FloatingPanel.anyClosesOnEsc ||
    menubar.isOpen ||
    viewport.cubeOwnsEscape ||
    document.querySelector(".choice-backdrop") !== null
  );
}
window.addEventListener("keydown", (e) => {
  escForCut =
    e.key === "Escape" &&
    !isImeComposing(e) &&
    !isEditableTarget(e.target) &&
    section.kept &&
    !toolBusy() &&
    !sketch.active &&
    !escClosesSomethingElse() &&
    overlay.selectedRegions().length === 0 &&
    viewport.getSelectedBodies().length === 0 &&
    viewport.getSelectedFaceIds().length === 0 &&
    viewport.selectedEdgeSelectors().length === 0 &&
    selectedFeature == null;
}, true);
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && escForCut) section.clear();
  escForCut = false;
});
// Esc clears a pre-selected profile-area selection (when not in a tool/sketch)
window.addEventListener("keydown", (e) => {
  // Escape is how an IME CANCELS a conversion; while one is running the key
  // never reaches the app's meaning of Escape.
  if (isImeComposing(e)) return;
  if (e.key === "Escape" && !toolBusy() && !sketch.active && overlay.selectedRegions().length) {
    overlay.clearRegionSelection();
    setPrompt(null);
  }
});

// per-body show/hide (MCAD-style eye toggle); re-renders without a sidecar rebuild
tree.isBodyVisible = (id) => store.isBodyVisible(id);
tree.onToggleBody = (id) => {
  store.setBodyVisibility(id, !store.isBodyVisible(id));
  tree.refresh();
};

// per-construction-plane show/hide (eye toggle); re-syncs the datum quads, no rebuild
tree.isPlaneVisible = (id) => store.isPlaneVisible(id);
tree.onTogglePlane = (id) => {
  store.setPlaneVisibility(id, !store.isPlaneVisible(id));
  syncDatumPlanes();
  tree.refresh();
};

// body multi-selection (Bodies select mode) — viewport ↔ tree kept in sync
tree.isBodySelected = (id) => viewport.getSelectedBodies().includes(id);
// preferred by the tree: one call per render rather than one per body
tree.selectedBodyIds = () => viewport.getSelectedBodies();
tree.onSelectBody = (id, additive) => {
  const cur = new Set(viewport.getSelectedBodies());
  if (additive) cur.has(id) ? cur.delete(id) : cur.add(id);
  else { cur.clear(); cur.add(id); }
  viewport.setSelectedBodies([...cur]);
};
// picking a colour deselects the body, or the selection paint hides the colour
tree.onBodyColored = (id) => {
  const cur = viewport.getSelectedBodies();
  if (cur.includes(id)) viewport.setSelectedBodies(cur.filter((b) => b !== id));
};
tree.onSplitWithPlane = (id) => {
  lastAction = "split"; // "Repeat Split Body", as from the canvas menus
  starters.startSplit({ planeId: id });
};
// rename / delete from the browser tree. Sketches & planes are features → patch
// or remove them; body names are display-only overrides; deleting a body appends
// a removeBody feature (see store). All paths re-emit and re-render the tree.
tree.onRenameSketch = (id, name) => store.updateFeature(id, { name } as Partial<Feature>);
tree.onDeleteSketch = (id) => void deleteFeature(id);
tree.onRenamePlane = (id, name) => store.updateFeature(id, { name } as Partial<Feature>);
tree.onDeletePlane = (id) => store.removeFeature(id);
tree.onRenameBody = (id, name) => store.setBodyName(id, name);
tree.onDeleteBody = (id) => store.removeBody(id);
viewport.onBodySelectionChange = () => {
  tree.refresh();
  if (toolBusy()) return;
  const sel = viewport.getSelectedBodies();
  // Selecting the body opens its maker's values in the inspector. A box created
  // from the Primitives menu appears in the browser ONLY as a body row, and
  // that row used to set the viewport selection and nothing else — so there was
  // no path from "I just made a box" to its Length/Width/Height except double-
  // clicking the timeline chip or clicking a face in Faces mode. The reporter
  // found neither: "the dimensions do not change ... certainly not intuitive"
  // (18abd1bb, and c8531ceb before it). soleFeatureForBody returns null for a
  // body more than one feature touched, so the panel is only ever hijacked
  // where the answer is unambiguous.
  if (sel.length === 1) {
    const maker = soleFeatureForBody(store.buildState.result?.bodies, sel[0]!);
    // inspector only, NOT selectFeature: the tree must keep showing the BODY as
    // the selected row, which is what the user clicked.
    if (maker) inspector.select(maker);
  }
  setPrompt(sel.length ? t("status.bodiesSelected", { count: sel.length }) : null);
};
// Esc clears the ambient selection the prompt just promised it would.
// NOT gated on `viewport.selecting` any more: clicking a body in the browser
// tree calls setSelectedBodies whatever the mode is, so in the default Faces
// mode the body went orange, the prompt said "Esc to clear", and Escape did
// nothing — reported twice, by two users on two builds (58ea6926, b2ac3ceb).
// Faces/edges made the same promise via onSelectionChange and had NO handler
// at all; same defect, so it is cleared here too.
window.addEventListener("keydown", (e) => {
  // Escape cancels an IME conversion; that keystroke is never the app's.
  if (isImeComposing(e)) return;
  // `!toolBusy()` rather than an early return: a running tool owns Escape and
  // will cancel itself, so this is "not my key", not a refusal to voice — the
  // same shape as the region handler above (featureStarters.test.ts reads it).
  if (e.key === "Escape" && !toolBusy() && !sketch.active) {
    if (viewport.getSelectedBodies().length) viewport.setSelectedBodies([]);
    else if (viewport.selectedEdgeSelectors().length) {
      viewport.clearSelection();
      setPrompt(null);
    }
  }
});

// --- sketch overlays follow the document (when not actively sketching) ---
store.onDocChange(() => {
  if (!sketch.active) overlay.update(store.document);
});

// --- selected-edge hint: tells you pre-selection is usable by Fillet/Chamfer ---
viewport.onSelectionChange = () => {
  if (toolBusy()) return;
  const n = viewport.selectedEdgeSelectors().length;
  setPrompt(n ? t("status.edgesSelected", { count: n }) : null);
};

// --- rebuild pipeline -> viewport ---
// What the camera and the user are still owed by the document on screen: a Fit
// for every document that replaces the last one (Open, the recent list,
// Recover, File > New, Close) and for the blank one at launch, a camera that
// forgets the user's moves over the document it replaced, and the hidden-bodies
// cue for a load. loadDebts.ts decides which build owes them; a progressive
// load pays the fit on its FIRST frame when the manifest's box can be trusted,
// so the camera settles before any geometry exists and never moves again while
// chunks land, and otherwise the commit pays it. With bodies hidden, the commit
// also narrows it to the visible ones.
const owed = new LoadDebts();
// The hidden-bodies cue on screen, if any. It describes one document and its
// Show all acts on whichever is open when clicked, so it goes with its document:
// left up, it described the file before, and its Show all un-hid the bodies the
// NEXT file had been saved with hidden.
let hiddenCue: { message: string; dismiss: () => void } | null = null;
store.onReplace((how) => {
  owed.replaced(how);
  hiddenCue?.dismiss();
  hiddenCue = null;
  // The section cut and its arrow belong to the document they were opened on.
  // Here rather than in newDocument/openDoc because this is the one place every
  // replace passes through: the menubar, Ctrl+N/O/W, the ribbon, the palette,
  // the recent list and Recover (f36c1c7a).
  section.documentReplaced();
  // So does an open modeling tool. Its uncommitted feature rides on every
  // rebuild (store.setPreview / setEditPreview) and nothing on a replacement
  // clears it, so Ctrl+N or Ctrl+O mid-extrude built the old document's taper
  // or up-to preview into the new one. Cancelled here, after the user agreed
  // to the replacement, rather than before the question.
  cancelModelingTool();
  // an agent's grants, approvals and references were about the old document
  agent.documentReplaced();
});

// Each body's colour for the viewport: its appearance colour when it has one
// (unless View ▸ Print colours is on), else its assigned palette slot's colour.
function computeBodyPaint(bodies = store.buildState.result?.bodies): Record<string, string> {
  const pal = store.colorPalette;
  const looks = printColorsView() ? {} : store.bodyAppearances;
  const out: Record<string, string> = {};
  for (const b of bodies ?? []) {
    const a = looks[b.id];
    const look = a ? resolveAppearance(a) : null;
    if (look) {
      out[b.id] = look.color;
      continue;
    }
    const slot = store.bodyColorSlot(b.id);
    if (slot != null && pal[slot]) out[b.id] = pal[slot].color;
  }
  return out;
}

// Each body's material look (metal, glass, wood...) for the viewport; empty
// under View ▸ Print colours, which shows the plain print colours.
function computeBodyAppearance(): Record<string, AppearancePreset> {
  if (printColorsView()) return {};
  const out: Record<string, AppearancePreset> = {};
  for (const [id, a] of Object.entries(store.bodyAppearances)) {
    const look = resolveAppearance(a);
    if (look) out[id] = look;
  }
  return out;
}
// An appearance change is a document change with no rebuild (and so is its
// undo), so the viewport hears of it here, not from a build.
function repaintAppearance() {
  viewport.setBodyPaint(computeBodyPaint());
  viewport.setBodyAppearance(computeBodyAppearance());
}
store.onDocChange(() => repaintAppearance());

// two-tone texture inlays: per-face palette overrides (global face id → hex),
// from the sidecar's textureColorSlots (dense per-body face array, sparse key).
function computeTexturePaint(): Record<number, string> {
  const pal = store.colorPalette;
  const out: Record<number, string> = {};
  for (const b of store.buildState.result?.bodies ?? []) {
    const slots = b.textureColorSlots;
    if (!slots) continue;
    for (let i = 0; i < slots.length; i++) {
      const s = slots[i];
      if (s != null && pal[s]) out[b.faceStart + i] = pal[s]!.color;
    }
  }
  return out;
}

// Failed-commit visibility: a feature that errors in the rebuild leaves the
// model looking UNCHANGED (its body keeps the old mesh), so without an active
// notification the only signal is the small status line — "nothing happened".
// Diff each completed build's failing-feature set against the previous one and
// toast every NEW failure; if it's the feature the user JUST committed from an
// interactive tool, select it immediately (red chip scrolls into view).
let prevErrorIds = new Set<string>();
// The failure toasts on screen, by feature. The one for the feature the user
// just committed stays up until they close it ("I suggest letting the user
// close the dialogue rather than timeout", 4875dacc). The rest (a document
// opening with failures, an upstream edit that breaks several) get reading
// time for their length and then go, so they cannot park a stack of red over
// the viewport. Either kind also goes by itself once it stops being true: when
// its feature builds again, and with its document, whose feature its Show selects.
const failureToasts = new Map<string, () => void>();
store.onReplace(() => {
  for (const dismiss of failureToasts.values()) dismiss();
  failureToasts.clear();
  // Ids restart with each document, so the selection would otherwise move to
  // whatever feature of the new one has the same id, and Delete would take it.
  selectFeature(null);
  // What was already said was about the old document's features. The new one
  // has ids of its own, so its failing f5 is news even if the old f5 failed.
  prevErrorIds = new Set();
  warningToasts.clear();
  failedEdgeMids.clear();
});
// a sketch copy's parameter bindings belong to the document it was copied from
store.onReplace(() => noteDocumentReplaced());
// Mesh first, then swap: the bare mesh of a file being imported, drawn while
// its surfaces are recognised (store.importPreview, set by io/files.ts).
store.onImportPreview((p) => {
  if (p) viewport.showImportPreview(p.positions, p.indices);
  else viewport.clearImportPreview();
});
// The split, merge and separate warnings, and a join's pieces left out, already
// toasted (toastsWarnings in splitWarnings.ts), by what they are about (feature,
// and per note its code, body and count; SplitWarning.key), so each is said once
// rather than on every rebuild that repeats it, a rename of the body included.
// A toast goes with its warning, and with its document.
const warningToasts = new WarningToasts();
// Failed fillet/chamfer edges (midpoints per feature id) — survives sidecar
// cache-hit rebuilds that re-emit the error without its diagnostics.
const failedEdgeMids = new Map<string, [number, number, number][]>();
const ownCommit = new OwnCommit(store);
function noteCommitted(id: string | null) {
  ownCommit.note(id);
}
// Breadcrumb state for setStatus, which lives down in the helpers. It has to be
// declared UP HERE: setStatus is a hoisted function declaration, so the
// subscribers registered just below can call it long before module evaluation
// reaches the helpers. As a `let` down there it sat in the temporal dead zone,
// and the first status of a run is "connecting to sidecar…" from
// geometry.onStatus — which threw, aborting the rest of main.ts with it.
let lastStatusCrumb = "";

// --- progressive display -------------------------------------------------
// The ONLY subscriber to the chunk channel. A chunked reply reaches the viewport
// here and nowhere else: store.buildState.result keeps pointing at the PREVIOUS
// document for the whole stream, so export, the browser tree, and every feature
// that bakes body ids into the document are structurally unable to see a partial
// model. The completed build below is still what makes it official.
store.onBuildChunk((c) =>
  showChunk(viewport, owed, c, (id) => store.isBodyVisible(id), (manifest) =>
    viewport.setBodyPaint(computeBodyPaint(manifest)),
  ),
);
store.onBuildAbort(() => viewport.abortProgressiveModel());

// "Still working on the Mirror at step 86: wait, or Stop?" when one step runs
// past the sidecar's stall limit (see stallNotice.ts).
const stallNotice = new StallNotice(toast, () => void store.cancelBusy());
// The same question for an import gone quiet past its budget, with Wait as
// the second answer: the sidecar asks instead of stopping it.
wireImportStallNotice(store, toast);

store.onBuild((s) => {
  // Every state, even one this handler otherwise ignores: the owing build is
  // recognised by its start, and what it leaves unpaid at its settle is dropped
  // (bar one case, a build that built nothing: see loadDebts.ts).
  const due = owed.onBuild(s, store.hasPreview);
  stallNotice.update(s, store.document.features);
  // Only render COMPLETED builds. A `building` tick carries the previous result
  // (the new geometry isn't ready yet); re-rendering it would momentarily revert an
  // in-progress ghost (a committed Move/Press-Pull) to the old placement until the
  // real rebuild lands. Skipping it keeps the ghost on screen seamlessly.
  // The model itself: buildDisplay.ts, which the tests drive against the store.
  if (showSettledBuild(viewport, s, due, (id) => store.isBodyVisible(id))) {
    viewport.setBodyPaint(computeBodyPaint()); // apply assigned per-body colors
    viewport.setBodyAppearance(computeBodyAppearance()); // + their material looks
    viewport.setTexturePaint(computeTexturePaint()); // + per-face inlay colors
  }
  if (s.result && !s.building) {
    // A document that opens with most of its bodies hidden looks empty or
    // broken, and the eye icons in the Browser are the only other trace.
    const bodyIds = (s.result.bodies ?? []).map((b) => b.id);
    const hiddenNow = () => hiddenBodiesCue(bodyIds, (id) => store.isBodyVisible(id));
    // A cue already up goes as soon as what it says stops being true. Bodies
    // shown with Shift+H, the View menu or an eye icon left "All 2 bodies ...
    // are hidden" up over a view that was no longer empty.
    if (hiddenCue && hiddenNow()?.message !== hiddenCue.message) {
      hiddenCue.dismiss();
      hiddenCue = null;
    }
    const cue = due.cue && bodyIds.length ? hiddenNow() : null;
    if (cue) {
      const dismiss = toast(cue.message, {
        kind: cue.kind,
        // Every body hidden means an empty view, and this button is the way
        // back, so it stays until used or dismissed: a load can run for over a
        // minute, long enough to look away. Most hidden is usually deliberate
        // (an isolated part, saved), so that one goes on its own.
        timeout: cue.kind === "warning" ? 0 : 10000,
        action: { label: t("viewport.hiddenBodies.showAll"), onClick: () => handleAction("show-all-bodies") },
      });
      hiddenCue = { message: cue.message, dismiss };
    }
    // Failed-edge red paint (fillet/chamfer edgeOpFailed diagnostics). Runs for
    // BOTH committed and preview builds (a just-toggled bad edge should turn
    // red live), unlike the toast gate below. The sidecar's prefix cache
    // re-emits errors but NOT diagnostics on cache-hit resumes, so failed mids
    // are cached per feature here and dropped only when the feature's error
    // clears from featureErrors (content-keyed caching guarantees the cached
    // mids stay valid exactly as long as the failing feature is unchanged).
    {
      const errIds = new Set(
        (s.result.featureErrors ?? []).map((e) => e.feature_id).filter(Boolean) as string[],
      );
      for (const d of s.result.diagnostics ?? []) {
        if (d.kind === "edgeOpFailed" && d.feature_id && d.failed?.length) {
          failedEdgeMids.set(d.feature_id, d.failed.map((e) => e.mid));
        }
      }
      for (const id of [...failedEdgeMids.keys()]) {
        if (!errIds.has(id)) failedEdgeMids.delete(id);
      }
      viewport.setErrorEdgeMids([...failedEdgeMids.values()].flat());
    }
    // toast NEW feature errors (skip preview builds — they carry a transient
    // un-committed feature whose failures resolve on commit/cancel)
    if (!store.hasPreview) {
      const errs = s.result.featureErrors ?? [];
      const ids = new Set(errs.map((e) => e.feature_id).filter(Boolean) as string[]);
      // A split, merge or separate that BUILT but has something to say, or a
      // cut that only reached hidden bodies, or a join that left pieces out
      // (splitWarnings.ts has the rule): one toast per feature, said once, not
      // again on every rebuild that repeats it. BEFORE the errors: the stack
      // keeps 3 and drops the oldest, so a warning toasted after an error would
      // be what pushes it out.
      const named = store.namedBodies(s.result.bodies);
      const typeOf = (fid: string) => store.document.features.find((x) => x.id === fid)?.type;
      const warnings = splitWarningsToShow(
        s.result.diagnostics,
        (fid) => toastsWarnings(typeOf(fid)),
        ids,
        (d) => diagnosticText(d, named),
        (d) => diagBodyName(d, named),
      );
      warningToasts.sync(warnings, (w) => {
        const fid = w.featureId;
        const type = typeOf(fid);
        const label = type ? (FEATURE_META[type]?.label ?? type) : fid;
        return toast(t("feature.warned", { name: label, reason: w.text }), {
          kind: "warning",
          action: { label: t("common.show"), onClick: () => showFeature(fid) },
          keepOnAction: true,
        });
      });
      for (const [id, dismiss] of failureToasts) {
        if (ids.has(id)) continue;
        dismiss();
        failureToasts.delete(id);
      }
      for (const e of errs) {
        if (!e.feature_id || prevErrorIds.has(e.feature_id)) continue;
        const f = store.document.features.find((x) => x.id === e.feature_id);
        const label = f ? (FEATURE_META[f.type as keyof typeof FEATURE_META]?.label ?? f.type) : e.feature_id;
        const id = e.feature_id;
        // A saved reference a face pick can repair is the one failure the user
        // can actually fix from here, so offer the repair instead of a bare
        // "Show" (repairableDiagFor owns which codes qualify — broader than
        // ambiguity, but NOT every fallback). Without this the toast is a dead
        // end.
        const repairable = repairableDiagFor(s.result?.diagnostics, id);
        const action = repairable?.at
          ? { label: t("feature.repickFace"), onClick: () => starters.repickReference(id, repairable.at!) }
          : { label: t("common.show"), onClick: () => showFeature(id) };
        failureToasts.get(id)?.();
        failureToasts.set(
          id,
          toast(t("feature.failed", { name: label, reason: featureErrorText(e, store.namedBodies(s.result.bodies), store.document.features) }), {
            kind: "error",
            action,
            // sticky (0) only for the user's own commit; the rest get toastTimeout's
            // reading time. See failureToasts.
            ...(ownCommit.is(id) ? { timeout: 0 } : {}),
            // Show leaves the message up; a repick starts the tool that settles it
            keepOnAction: !repairable?.at,
          }),
        );
        if (ownCommit.is(id)) selectFeature(id);
      }
      prevErrorIds = ids;
      ownCommit.settled();
    }
  }
  syncDatumPlanes();
  // Repaint the committed sketch curves too. They are drawn at the plane the
  // LAST BUILD resolved (overlay.resolvedPlanes), and every mutation path emits
  // the document BEFORE it schedules the rebuild — so the doc-change repaint
  // always runs against the PREVIOUS build's planes, and a face-anchored sketch
  // would stay one edit behind the cut it drives until something else changed.
  if (s.result && !s.building && !sketch.active) overlay.update(store.document);
  if (s.cancelled && !s.building) {
    // the user stopped it: not a fault, so not red
    setStatus(t("status.rebuildCancelled"), "");
  } else if (s.errorMessage) {
    setStatus(buildErrorStatus(s.errorFeatureId, s.errorMessage, store.document.features), "error");
  } else if (!s.building) {
    setStatus(t("status.ready"), "connected");
  }
});

// reflect the document's datum/construction planes as selectable quads in 3D.
// Resolved client-side (source plane + offset along its normal) so no rebuild is
// needed just to move/show a plane — but only for the planes the model actually
// HAS right now (timeline marker, suppression), which is what activeDatumPlanes
// decides. Drawing them all leaves a plane the rebuild never made on screen and
// in the pick set (report 9ee3fb35).
function syncDatumPlanes() {
  // While a feature is being edited the model is rolled back to just before
  // it, and so are the planes: a datum made after the edited feature does not
  // exist there, and drawn as a live quad it was pickable as the tool of the
  // very split being edited (which then failed on rebuild).
  const editing = store.editPreviewId;
  const editAt = editing ? store.document.features.findIndex((f) => f.id === editing) : -1;
  viewport.setDatumPlanes(activeDatumPlanes(store.document.features, {
    rollbackIndex: editAt >= 0 ? Math.min(store.rollbackIndex, editAt) : store.rollbackIndex,
    isSuppressed: (id) => store.isSuppressed(id),
    isVisible: (id) => store.isPlaneVisible(id),
    resolvedPlanes: store.buildState.result?.planes,
  }));
  viewport.highlightDatum(selectedFeature);
}

geometry.onStatus((connected) => {
  // "connecting to sidecar…" is only true while we are actually still dialling.
  // Once the shell has reported the engine gone the client has stopped, and a
  // status line that keeps promising a connection is the same lie the endless
  // reconnect toast was.
  if (!connected) setStatus(engineDown ? ENGINE_DOWN : t("status.connecting"), "error");
  else {
    // A socket that actually opened is the only thing that can retire the
    // report of a dead engine: after "Try again" the flag stays set until one
    // does, so the status line is never optimistic on the strength of a click.
    engineDown = false;
    // Connected is not ready: the engine's worker may still be starting, and
    // on a slow machine's first launch that took minutes (report 7e758483).
    // "connecting" in red was no longer true, and said nothing about waiting.
    // The rebuild below settles it to "ready" or to what went wrong.
    setStatus(t("status.engineStarting"), "");
    // A load whose build the dropped connection failed is still owed its Fit
    // and cue, and this rebuild of the same document pays them (loadDebts.ts).
    void store.rebuildNow();
  }
});

// The prompt for each sketch tool, as a locale key (sketch.prompt.<tool>); the
// text itself lives in locales/en.json.
const SKETCH_PROMPTS: Record<string, string> = {
  // Re-editing a sketch now lands here (sketchMode.enter), so this line is the
  // first thing a user sees over their existing geometry. It used to read only
  // "Pick a tool: …", which never mentioned that clicking the geometry does
  // anything — the same blind spot as field report c9db7ec2.
  select: "sketch.prompt.select",
  line: "sketch.prompt.line",
  rectangle: "sketch.prompt.rectangle",
  circle: "sketch.prompt.circle",
  arc: "sketch.prompt.arc",
  arcCenter: "sketch.prompt.arcCenter",
  spline: "sketch.prompt.spline",
  point: "sketch.prompt.point",
  polygon: "sketch.prompt.polygon",
  slot: "sketch.prompt.slot",
  circle2: "sketch.prompt.circle2",
  circle3: "sketch.prompt.circle3",
  centerRectangle: "sketch.prompt.centerRectangle",
  mirror: "sketch.prompt.mirror",
  dimension: "sketch.prompt.dimension",
  trim: "sketch.prompt.trim",
  fillet: "sketch.prompt.fillet",
  chamfer: "sketch.prompt.chamfer",
  offset: "sketch.prompt.offset",
  extend: "sketch.prompt.extend",
  break: "sketch.prompt.break",
  join: "sketch.prompt.join",
  move: "sketch.prompt.move",
  copy: "sketch.prompt.copy",
  rotate: "sketch.prompt.rotate",
  scale: "sketch.prompt.scale",
  horizontal: "sketch.prompt.horizontal",
  vertical: "sketch.prompt.vertical",
  parallel: "sketch.prompt.parallel",
  perpendicular: "sketch.prompt.perpendicular",
  equal: "sketch.prompt.equal",
  tangent: "sketch.prompt.tangent",
  coincident: "sketch.prompt.coincident",
  concentric: "sketch.prompt.concentric",
  midpoint: "sketch.prompt.midpoint",
  collinear: "sketch.prompt.collinear",
  symmetric: "sketch.prompt.symmetric",
  fix: "sketch.prompt.fix",
  lockDimension: "sketch.prompt.lockDimension",
};

// --- sketch mode state -> UI (ribbon context, palette, prompt) ---
let sketchWasActive = false;
sketch.onState = () => {
  if (sketch.active && !sketchWasActive) palette.emitAll(); // apply palette opts
  sketchWasActive = sketch.active;
  // The Dimension tool's right-click menu has its own Reference switch; without
  // this the palette's box kept the old value, and handed it to the next sketch.
  if (sketch.active) palette.set("reference", sketch.referenceDim);
  // opening or closing a sketch swaps what the panel lists, and a binding made
  // in the session changes a row without changing any geometry
  inspector.sketchChanged();
  // The undo/redo buttons live and die with the sketch history while a sketch is
  // open, and `store.onDocChange` cannot see that — the document does not change
  // when you draw a line. onState is where every in-sketch undo checkpoint lands
  // (see the `onState?.() // undo checkpoint` call sites in sketchMode), so it is
  // the only hook that fires often enough for the buttons to stay honest.
  refreshUndoButtons();
  ribbon.setContext(sketch.active ? "sketch" : "model");
  ribbon.setActiveSketchTool(sketch.tool);
  palette.setActiveTool(sketch.tool);
  // Only while a sketch is open: sketch.tool keeps its last value after Finish,
  // and the modeling tools have no equivalent broadcast to hook (each owns its
  // own phase inside src/features), so outside a sketch there is nothing armed
  // this can honestly report.
  toolCursor.setTool(sketch.active ? sketch.tool : null);
  palette.setVisible(sketch.active);
  setText(contextTab, sketch.active ? "ribbon.context.sketch" : "ribbon.context.solid");
  contextTab.classList.toggle("sketch", sketch.active);
  if (sketch.active) {
    // Move/Copy/Rotate/Scale say what to select while they are still choosing
    const promptKey = sketch.choosingPromptKey ?? SKETCH_PROMPTS[sketch.tool];
    setPrompt(promptKey ? t(promptKey) : null);
  } else {
    setPrompt(null);
  }
};

// --- sketch palette toggles -> sketch/overlay ---
palette.onToggle = (key, value) => {
  switch (key) {
    case "lockView": sketch.setViewLocked(value); break;
    case "construction": sketch.setConstruction(value); break;
    case "reference": sketch.setReferenceDim(value); break;
    case "grid": sketch.setGridVisible(value); break;
    case "snap": sketch.setGridSnap(value); break;
    case "autoConstrain": sketch.setAutoConstrain(value); break;
    case "profile": overlay.setFillsVisible(value); break;
    case "dimensions": sketch.setDimensionsVisible(value); break;
    case "constraints": sketch.setConstraintsVisible(value); break;
  }
};
palette.onLookAt = () => sketch.lookAt();
palette.onAction = handleAction; // the constraint grid: the ribbon's own dispatch
sketch.onConstructionShown = (on, mixed) => palette.show("construction", on, mixed);

// The ribbon's ⋯ overflow list and its split-button ▾ dropdowns drop into the
// band the Sketch Palette is docked in, at z-index 3000 against the palette's
// 20. On a 1280-wide window the popup covered 76% of the palette and took the
// clicks for all nine of its controls — pressing "Look At" armed Trim (report
// e50b83c7). The palette steps aside while a dropdown is open rather than
// moving: a palette that jumps sideways is a second surprise, and moving it
// would only shift which widths collide.
//
// `sketch.active` is the same term as the setVisible call in sketch.onState
// above, deliberately: leaving a sketch with a popup open runs setContext ->
// closePopup -> here, and a bare `!open` would resurrect the palette outside a
// sketch.
ribbon.onPopupToggle = (open) => palette.setVisible(!open && sketch.active);

// --- view controls (all routed through handleAction so the command palette,
// keymap and buttons share one dispatch) ---
document.querySelectorAll<HTMLButtonElement>("[data-view]").forEach((btn) => {
  btn.addEventListener("click", () => handleAction(btn.dataset.view as string));
});
document.getElementById("fit")!.addEventListener("click", () => handleAction("fit"));

// Faces / Bodies selection-filter toggle (Bodies mode = click whole bodies to move)
const selBtn = document.getElementById("selmode") as HTMLButtonElement;
selBtn.addEventListener("click", () => handleAction("selmode"));

// unit selector (display/input only; geometry stays in mm)
const unitSel = document.getElementById("unit") as HTMLSelectElement;
unitSel.value = getUnit();
unitSel.addEventListener("change", () => {
  const u = asUnit(unitSel.value);
  if (u) setUnit(u);
});
const projBtn = document.getElementById("proj") as HTMLButtonElement;
projBtn.addEventListener("click", () => handleAction("persp"));

const panels = createPanels({ store, viewport, geometry, hasBody, setStatus, selBtn });
createBugReporter({ store, geometry, viewport, sketch }); // floating bug icon, bottom-right
// clicking the live print-progress pill opens the camera on the active printer.
setPrinterPillClick(() => void panels.showCameraPanel(activePrinterId()));

function editFeature(id: string) {
  selectFeature(id);
  // never open a second interactive tool on top of one — and say so: this is
  // reached by double-clicking a timeline feature and by the tree's edit-sketch,
  // both deliberate clicks that otherwise looked like the row was broken.
  if (toolBusy()) { setStatus(TOOL_BUSY_MESSAGE, ""); return; }
  const f = store.document.features.find((x) => x.id === id);
  if (!f) return;
  if (store.isSuppressed(id)) {
    setStatus(t("status.unsuppressToEdit"), "");
    return;
  }
  const idx = store.document.features.findIndex((x) => x.id === id);
  if (idx >= store.rollbackIndex) {
    setStatus(t("status.rollForwardToEdit"), "");
    return;
  }
  // A cancel changes no selection, but it ends the tool, so the inspector is
  // drawn again out of its read-only state.
  const done = (cid: string | null) => {
    noteCommitted(cid);
    if (cid) selectFeature(cid);
    else inspector.refresh();
  };
  // Where every arm lands when the gesture cannot open an interactive tool: the
  // inspector IS the edit surface, so name the feature and put the caret in its
  // first field. One helper rather than a literal per arm — a parameter-bound
  // fillet (startEdit declines) used to get an unnamed generic hint and NO
  // caret, i.e. strictly worse affordance than a cylinder, which reached the
  // default arm below and got both (field report c8531ceb).
  const toInspector = () => {
    setStatus(editHint(f.type, f), "");
    inspector.select(id, true);
  };
  switch (f.type) {
    case "sketch":
      // planeOf, not f.plane: reopening a face-anchored sketch must start from
      // the plane the last rebuild resolved, because snapshotFeature bakes
      // whatever we open with straight back into `plane` on close. Opening at
      // the stale cache and closing unchanged silently undoes the follow.
      sketch.enter(planeOf(f, store.buildState.result?.planes, store.document.features), store, id);
      break;
    case "fillet":
    case "chamfer":
    // a sweep along body edges re-opens its path in the same edge picker; a
    // sketch-path or helix sweep returns false and goes to the inspector
    case "sweep":
      // false = not tool-editable (parameter value / structural selectors)
      if (!edgeFeature.startEdit(id, done)) toInspector();
      break;
    case "extrude":
      if (!extrude.startEdit(id, done)) toInspector();
      break;
    case "texture":
      if (!textureTool.startEdit(id, done)) toInspector();
      break;
    case "textOnFace":
      if (!textOnFaceTool.startEdit(id, done)) toInspector();
      break;
    case "thread":
      if (!threadTool.startEdit(id, done)) toInspector();
      break;
    // Re-opens the Split Body panel with the split's fields, keep and offset,
    // on the model as it stood before the split. A split had no arm, so its
    // cut could only be deleted and redone.
    case "split":
      if (!splitTool.startEdit(id, done)) toInspector();
      break;
    // An offset plane had NO arm at all, so it fell to the default below and the
    // only way to move one was to type a number into the inspector's Offset
    // field. Nothing in the app could drag it: this tool was creation-only and
    // Move takes bodies. Re-opening it here gives the same arrow that placed it
    // (field report df10c0b3).
    case "datumPlane":
      if (!planeOffset.startEdit(id, done)) toInspector();
      break;
    // Re-opens the Move panel on the move's values, on the model as it stood
    // before the move. Before the panel a move had no arm, and its rotation
    // could only be typed into the inspector.
    case "move":
      if (!moveTool.startEdit(id, done)) toInspector();
      break;
    default:
      // The remaining 24 types have no interactive tool at all; a cylinder
      // reached this arm as a bare `break;` and gave no sign whatsoever, which
      // read as "the row is broken". editHint also covers the types with NO
      // fields, which render a named empty state instead of a blank panel.
      toInspector();
      break;
  }
  // The feature was put in the inspector BEFORE its tool opened, so draw it
  // again read-only: whatever is typed there mid-edit, the tool's commit would
  // otherwise write over. Only when a tool did open: the toInspector arms want
  // the caret they just placed, and a redraw would take it away.
  if (featureToolActive()) inspector.refresh();
}

// --- ribbon / keymap actions ---
const SKETCH_TOOLS = new Set([
  "line", "rectangle", "centerRectangle", "circle", "circle2", "circle3",
  "arc", "arcCenter", "polygon", "slot", "spline", "point", "text", "project",
  "boltCircle", "hexHoles", "gridHoles", "patternRect", "patternCircular", "patternPath", "honeycomb",
]);
// sketch MODIFY tools (ribbon action -> sketch tool name)
const SKETCH_MODIFY: Record<string, SketchTool> = {
  trim: "trim",
  "fillet-sketch": "fillet",
  "chamfer-sketch": "chamfer",
  offset: "offset",
  extend: "extend",
  break: "break",
  "join-sketch": "join",
  "mirror-sketch": "mirror",
  "move-sketch": "move",
  "copy-sketch": "copy",
  "rotate-sketch": "rotate",
  "scale-sketch": "scale",
  dimension: "dimension",
  horizontal: "horizontal",
  vertical: "vertical",
  parallel: "parallel",
  perpendicular: "perpendicular",
  equal: "equal",
  tangent: "tangent",
  coincident: "coincident",
  concentric: "concentric",
  midpoint: "midpoint",
  collinear: "collinear",
  symmetric: "symmetric",
  fix: "fix",
};

/** Leave a sketch WITHOUT committing it. Until this existed the only exit from
 *  the sketcher was the green Finish (Escape just returns to the select tool,
 *  and any 3D command commits first), so a sketch entered by accident — Offset
 *  Plane opens one on the plane it makes — could only be got rid of by
 *  committing it and then deleting the row (d911463c, 40c85f97). cancel() drops
 *  the session and never touches the datum, so the plane survives.
 *
 *  The confirm is gated on there being something to lose: leaving a sketch you
 *  never drew in is not a decision worth a dialog, and that is the exact case
 *  both reports were stuck in. window.confirm is a no-op in Tauri's WebKitGTK
 *  webview, so this uses the native dialog like newDocument() does. */
async function cancelSketch() {
  if (!sketch.active) return;
  if (sketch.hasDrawnGeometry()) {
    const { ask } = await import("@tauri-apps/plugin-dialog");
    const ok = await ask(t("sketch.cancel.confirm"), {
      title: t("sketch.cancel.title"),
      kind: "warning",
      okLabel: t("sketch.cancel.discard"),
      cancelLabel: t("sketch.cancel.keep"),
    });
    if (!ok) return;
  }
  sketch.cancel();
  setStatus(t("status.sketchCancelled"), "");
}

/** The actions that change only what is on screen: the view bar, the selection
 *  filter, body visibility, the shortcut list. None of them is a modelling
 *  command, so handleAction answers them before the line that finishes an open
 *  sketch: pressing Fit to see the whole drawing used to close it. True when
 *  `action` was one of them. */
function handleViewAction(action: string): boolean {
  switch (action) {
    case "fit":
      viewport.fitView();
      return true;
    case "iso":
    case "top":
    case "front":
    case "right":
      viewport.setStandardView(action as StandardView);
      return true;
    case "persp": {
      const mode = viewport.cycleProjection();
      setText(projBtn, mode === "auto" ? "menu.view.projection.auto" : mode === "ortho" ? "menu.view.projection.ortho" : "menu.view.projection.persp");
      return true;
    }
    case "selmode": {
      const next = viewport.selecting === "faces" ? "bodies" : "faces";
      viewport.setSelectionMode(next);
      splitTool.selectionModeChanged(); // the switch cleared the targets' paint
      setText(selBtn, next === "bodies" ? "menu.view.select.bodies" : "menu.view.select.faces");
      selBtn.classList.toggle("active", next === "bodies");
      return true;
    }
    case "selmode-faces":
    case "selmode-bodies": {
      const mode = action === "selmode-bodies" ? "bodies" : "faces";
      viewport.setSelectionMode(mode);
      splitTool.selectionModeChanged();
      setText(selBtn, mode === "bodies" ? "menu.view.select.bodies" : "menu.view.select.faces");
      selBtn.classList.toggle("active", mode === "bodies");
      return true;
    }
    case "hide-selected": {
      const ids = viewport.getSelectedBodies();
      if (!ids.length) {
        setStatus(t("status.hideSelectFirst"), "");
        return true;
      }
      store.setBodiesVisibility(new Map(ids.map((id) => [id, false])));
      return true;
    }
    case "show-all-bodies":
      store.setBodiesVisibility(
        new Map((store.buildState.result?.bodies ?? []).map((b) => [b.id, true])),
      );
      return true;
    case "shortcut-help":
      toggleShortcutHUD();
      return true;
  }
  return false;
}

function handleAction(action: string) {
  // The command palette (S, GH #77) runs nothing by opening: it must not become
  // "Repeat", end a section cut, or finish the sketch it was opened from, so it
  // is answered before any of the lines below can see it.
  if (action === "command-palette") return void cmdk.open(sketch.active ? "sketch" : "model", lastPointer);
  if (!NON_REPEATABLE.has(action)) lastAction = action; // for "Repeat <command>"
  // A section cut is a VIEW state, not a mode. Starting any other tool hands the
  // cut over to the viewport and takes the gizmo down, rather than the tool
  // refusing because toolBusy() counts section.active — which is what made
  // "sketch inside a section" impossible (#17). Applies to every tool, not just
  // Sketch: there is no reason Fillet should be the one command you cannot run
  // while looking inside a part. "section" itself still toggles.
  if (section.active && action !== "section") section.stop(true);
  // Select is in neither table below because it draws and modifies nothing — it
  // is how you get BACK to picking entities. It needs its own line for the same
  // reason field report c9db7ec2 exists: every other route to it (ribbon, key,
  // palette) dead-ends here, and handleAction's switch has no default: case, so
  // an unrouted action would leave the new button silently doing nothing.
  if (action === "select") {
    if (sketch.active) sketch.setTool("select");
    else setStatus(t("status.enterSketchToSelect"), "");
    return;
  }
  // Chain select (#15): grow the selection to whole connected contours. Its own
  // line for the same reason `select` has one — it sets no tool, so neither
  // table below would route it and the key would silently do nothing.
  if (action === "select-chain") {
    if (!sketch.active) setStatus(t("status.enterSketchToSelect"), "");
    else if (!sketch.growSelectionToChains()) setStatus(t("status.chainNothingToGrow"), "");
    return;
  }
  // Construction <-> normal for the selection (X, report 2fc27cf1). Its own line
  // for the same reason as select-chain: it sets no tool.
  if (action === "toggle-construction") {
    if (!sketch.active) setStatus(t("status.enterSketchToModify"), "");
    else if (!sketch.setSelectedConstruction()) setStatus(t("status.constructionNothingSelected"), "");
    return;
  }
  // H / V: a dimension from the origin for the selection (a tester's FreeCAD
  // habit). Its own line for the same reason as select-chain: it sets no tool,
  // and the SKETCH_MODIFY route below would clear the selection it acts on.
  if (action === "origin-dim-h" || action === "origin-dim-v") {
    if (sketch.active) sketch.originDimension(action === "origin-dim-h" ? "h" : "v");
    else setStatus(t("status.enterSketchToModify"), "");
    return;
  }
  // Lock Dimension (report d3338e3a) acts on the selection when there is one,
  // which the SKETCH_MODIFY route below would clear before it got there.
  if (action === "lockDimension") {
    if (sketch.active) sketch.lockDimensionCommand();
    else setStatus(t("status.enterSketchToModify"), "");
    return;
  }
  // "Rect Pattern" / "Circular Pat." sit in the SKETCH ribbon's PATTERN group and
  // pattern sketch GEOMETRY. Outside a sketch they fell through to the generic
  // sketch-tool arm below, which opens an interactive PLANE PICK — so a user who
  // had selected a body and clicked Rect Pattern got a prompt they did not read
  // and a button that appeared dead: "I click the item I want to use. Then I
  // click RECT PATT and it doesn't do anything" (field report a31a6213). Outside
  // a sketch, pattern the BODY, which is what the name promises; startBodyPattern
  // speaks if there is no body to pattern.
  if (!sketch.active && (action === "patternRect" || action === "patternCircular")) {
    void starters.startBodyPattern(action === "patternRect" ? "rect" : "circular");
    return;
  }
  // Pattern on Path copies sketch geometry along a sketch curve: there is
  // nothing for it to do until a sketch with both is open.
  if (!sketch.active && action === "patternPath") {
    setStatus(t("status.patternPathNeedsSketch"), "");
    return;
  }
  // sketch CREATE tools: switch tool while sketching, else start a sketch with it
  if (SKETCH_TOOLS.has(action)) {
    if (sketch.active) sketch.setTool(action as SketchTool);
    else starters.startSketch(action as SketchTool);
    return;
  }
  // sketch MODIFY tools only make sense inside a sketch
  if (action in SKETCH_MODIFY) {
    const tool = SKETCH_MODIFY[action];
    if (sketch.active) { if (tool) sketch.setTool(tool); }
    else setStatus(t("status.enterSketchToModify"), "");
    return;
  }
  if (action === "finish") return void sketch.finish(true);
  if (action === "cancel-sketch") return void cancelSketch();
  // Sketch > Check. On demand only: a warning at Finish would sit on the path
  // every single sketch takes, and a checker's first job is to be trusted.
  if (action === "check-sketch") {
    if (sketch.active) sketch.runCheck();
    else setStatus(t("status.enterSketchToCheck"), "");
    return;
  }
  // The ribbon's Sketch Palette button also opens a palette folded to its
  // title bar (f119f25e), so anyone who folded it and forgot finds it again.
  if (action === "palette") {
    palette.setVisible(true);
    palette.setCollapsed(false);
    return;
  }
  // View > Side Panels (report 3d04e930) is a VIEW state, not a 3D modeling
  // command — the whole point is more sketch ROOM while sketching, so it must
  // not finish the active sketch as a side effect the way falling through to
  // the generic switch below would. Same reasoning as undo/redo just below.
  if (action === "toggle-panels") {
    panelsHidden = !panelsHidden;
    appEl.classList.toggle("panels-hidden", panelsHidden);
    return;
  }
  // View > Ground Grid and File > Save Image change nothing in the model, so
  // like Side Panels they must not finish an open sketch on the way. Save Image
  // only opens its panel here; OK says so if a sketch is still open then.
  if (action === "toggle-ground-grid") return void viewport.setGroundGrid(!viewport.groundGridOn);
  if (action === "toggle-print-colors") {
    setPrintColorsView(!printColorsView());
    return void repaintAppearance();
  }
  if (action === "save-image") return void saveImagePanel.show();
  if (handleViewAction(action)) return;
  // Undo/redo must be handled BEFORE the finish-the-sketch line below. They are
  // not 3D modeling commands: letting Ctrl+Z fall through would commit the sketch
  // and THEN undo it as a whole — which is the exact bug in-sketch undo exists to
  // fix, so routing it any later is silently a no-op.
  if (action === "undo") return void doUndo();
  if (action === "redo") return void doRedo();
  // Ctrl+C / Ctrl+X / Ctrl+V in a sketch (keymap.ts sends them only then):
  // the sketch's own clipboard, and like undo not a 3D command, so before
  // the line that finishes the sketch
  if (action === "sketch-copy") return void sketch.copySelection();
  if (action === "sketch-cut") return void sketch.cutSelection();
  // Ctrl+V: the keymap leaves its default to run, the engine's paste event,
  // which brings the system clipboard's text (installSketchPaste); armed
  // here, with this window's own clipboard as the fallback
  if (action === "sketch-paste") return void sketchPaste.armKeyPaste();
  // a 3D modeling command finishes the active sketch first (mainstream MCAD behavior)
  if (sketch.active) sketch.finish(true);

  switch (action) {
    case "sketch":
      starters.startSketch();
      break;
    case "offset-plane":
      starters.offsetPlane();
      break;
    case "extrude":
      starters.startExtrude();
      break;
    case "fillet":
      starters.startFillet();
      break;
    case "chamfer":
      starters.startChamfer();
      break;
    case "presspull":
      starters.startPressPull();
      break;
    case "mirror":
      void starters.startMirror();
      break;
    case "split":
      void starters.startSplit();
      break;
    case "combine":
      void starters.startCombine();
      break;
    case "datum-plane":
      starters.createDatumPlane();
      break;
    case "midplane":
      starters.createMidplane();
      break;
    case "plane-angle":
      starters.createPlaneAtAngle();
      break;
    case "plane-normal":
      starters.createPlaneNormal();
      break;
    case "plane-3-points":
      starters.createPlaneThreePoints();
      break;
    case "plane-2-edges":
      starters.createPlaneTwoEdges();
      break;
    case "import":
      void importModel(store, geometry);
      break;
    case "insert-part":
      insertPart();
      break;
    case "insert-canvas":
      canvasTool?.insert();
      break;
    case "save":
      void saveDocument(store);
      break;
    case "open":
      void openDoc();
      break;
    case "export":
      void exportModel(store, geometry);
      break;
    case "print-export":
      void exportPrintProject(store, geometry);
      break;
    case "print-orca":
      void openInOrca(store, geometry);
      break;
    case "print-send":
      void sendToPrinter(store, geometry);
      break;
    case "welcome":
      welcome.open();
      break;
    case "ta-publish":
      void publishToTinkerAtlas(store, geometry, viewport);
      break;
    case "revolve":
      void starters.startRevolve();
      break;
    case "loft":
      void starters.startLoft();
      break;
    case "sweep":
      void starters.startSweep();
      break;
    case "primitive":
      void starters.startPrimitive();
      break;
    case "shell":
      starters.startShell();
      break;
    case "offset-face":
      startFaceOffset("offsetFace");
      break;
    case "thicken":
      startFaceOffset("thicken");
      break;
    case "draft":
      starters.startDraft();
      break;
    case "texture":
      starters.startTexture();
      break;
    case "text-on-face":
      starters.startTextOnFace();
      break;
    case "thread":
      starters.startThread();
      break;
    case "pattern":
      void starters.startPattern();
      break;
    case "simplify-mesh":
      void starters.startSimplifyMesh();
      break;
    case "clean-up":
      starters.startCleanUp();
      break;
    case "scale":
      void starters.startScale();
      break;
    case "move":
      starters.startMove();
      break;
    case "measure":
      if (!hasBody()) {
        setStatus(t("status.needBody.measure"), "");
        break;
      }
      measure.start();
      break;
    case "properties":
      panels.showProperties();
      break;
    case "change-parameters":
      openParamsDialog(store);
      break;
    case "section":
      if (section.active) {
        section.stop();
        break;
      }
      // The gizmo is down but the cut is still on screen (kept with the check,
      // or it outlived a tool or a rebuild). Toggling Section is how you put
      // the model back together, as the chip's × does.
      if (section.kept) {
        section.clear();
        break;
      }
      // The reverse of the line at the top of handleAction: Fillet or Chamfer
      // owns the canvas and its pickable edges are not clipped, so a section
      // arrow on top of them would be two tools at once. Fillet started over a
      // section is fine, because that takes the arrow down first.
      if (edgeFeature.active) {
        setStatus(edgeFeature.toolKind === "sweep" ? t("feature.section.edgeFeatureBusySweep") : t("feature.section.edgeFeatureBusy"), "");
        break;
      }
      if (!hasBody()) {
        setStatus(t("status.needBody.section"), "");
        break;
      }
      void (async () => {
        const options: Record<SectionAxis, ChoiceOption<SectionAxis>> = {
          Z: { value: "Z", label: "Z", hint: t("feature.section.horizontalHint") },
          X: { value: "X", label: "X" },
          Y: { value: "Y", label: "Y" },
        };
        // The last cut's axis comes first, and choose() focuses the first
        // option: one Enter reopens the section where it was left.
        const ax = await choose(t("feature.section.axisTitle"), section.axisOrder().map((a) => options[a]));
        if (ax) section.start(ax);
      })();
      break;
    case "component-colors":
      if (!hasBody()) {
        setStatus(t("status.needBody.componentColors"), "");
        break;
      }
      viewport.setAnalysis(viewport.analysis === "component" ? "none" : "component");
      panels.closeOverhangSettings(); // leaving draft mode
      setStatus(viewport.analysis === "component" ? t("status.componentColorsOn") : t("status.componentColorsOff"), "");
      break;
    case "draft-analysis":
      if (!hasBody()) {
        setStatus(t("status.needBody.draftAnalysis"), "");
        break;
      }
      viewport.setAnalysis(viewport.analysis === "draft" ? "none" : "draft");
      if (viewport.analysis === "draft") {
        const { dir, threshold } = viewport.draftConfig;
        setStatus(t("status.overhang", { threshold, dir }), "");
        panels.showOverhangSettings();
      } else {
        panels.closeOverhangSettings();
        setStatus(t("status.draftAnalysisOff"), "");
      }
      break;
    case "zebra":
      if (!hasBody()) {
        setStatus(t("status.needBody.zebra"), "");
        break;
      }
      viewport.setZebra(!viewport.zebraOn);
      setStatus(viewport.zebraOn ? t("status.zebraOn") : t("status.zebraOff"), "");
      break;
    case "curvature":
      if (!hasBody()) {
        setStatus(t("status.needBody.curvature"), "");
        break;
      }
      viewport.setCurvatureCombs(!viewport.combsOn);
      setStatus(viewport.combsOn ? t("status.curvatureOn") : t("status.curvatureOff"), "");
      break;
    case "interference":
      void panels.showInterference();
      break;
    // --- global File / View commands (also reachable from the palette) ---
    case "new":
      void newDocument();
      break;
    case "saveas":
      void saveDocumentAs(store);
      break;
    case "compute-all":
      setStatus(t("status.computeAll"), "");
      void store.computeAllNow();
      break;
  }
}

// --- keymap (MCAD defaults) ---
/** the arrow-key view steps (shortcuts.ts), as Viewport.stepView's right/down */
const VIEW_STEP_DIRS: Record<string, { right: number; down: number }> = {
  "view-step-left": { right: -1, down: 0 },
  "view-step-right": { right: 1, down: 0 },
  "view-step-up": { right: 0, down: -1 },
  "view-step-down": { right: 0, down: 1 },
};
installKeymap(
  (a) => {
    // No key reaches the model from under a dialog: some (Settings, the welcome
    // screen) let keys through, to move focus between their buttons.
    if (isChoiceOpen()) return false;
    // An arrow-key view step is camera motion, the keyboard's mouse orbit, not a
    // command: it must not reach handleAction, which would take a section cut's
    // gizmo down and record "Repeat".
    const step = VIEW_STEP_DIRS[a];
    if (step) {
      viewport.stepView(step.right, step.down);
      return;
    }
    // while sketching, the sketch tool owns its tool keys + Esc/Enter
    if (sketch.active && SKETCH_TOOLS.has(a)) return;
    if (a === "escape") {
      if (!sketch.active && !extrude.active && !edgeFeature.active && !pressPull.active && !loftTool.active && !planeOffset.active) {
        viewport.clearSelection();
        selectFeature(null);
      }
      return;
    }
    // everything else — including the once-dead M/Move and T/Trim keys — routes
    // through the same dispatcher the ribbon and command palette use
    handleAction(a);
  },
  () => (sketch.active ? "sketch" : "model"),
);

// delete: a selected FACE → remove it and heal the solid (defeature — works on
// imported geometry, where there's no feature to delete); otherwise delete the
// selected timeline feature.
window.addEventListener("keydown", (e) => {
  if (isImeComposing(e)) return; // Backspace edits the composition, not the model
  if (isEditableTarget(e.target)) return; // typing in a field, not a shortcut
  // The key test comes FIRST on purpose: this listener sees every keystroke, so
  // refusing before it knows the key was Delete would have meant either silence
  // (what it did) or a status message on every letter typed.
  if (e.key !== "Delete" && e.key !== "Backspace") return;
  if (toolBusy()) { setStatus(TOOL_BUSY_MESSAGE, ""); return; }
  if (deleteSelectedFace()) return;
  if (selectedFeature) void deleteFeature(selectedFeature);
});

// F5 and Ctrl/Cmd+R are the BROWSER's reload, and this is a webview. Reloading
// throws the document away — the frontend owns it, the sidecar holds no state —
// and the app comes back offering to restore a recovery file. A user reached for
// F5 mid-operation expecting the viewport to refresh and got exactly that: "so I
// pressed F5 to see if it would refresh it... it took me to some dialogue which
// seemed to be a recovery document" (field report c2cac5f3). A desktop modeller
// has nothing to refresh, so the key should do nothing at all rather than
// silently discard unsaved work.
//
// Capture phase, so it lands before any tool's own keydown handler. Left working
// in DEV: reloading the shell by hand is part of working on it.
//
// Deliberately NOT gated on isImeComposing, unlike every other global handler
// here: this one only ever calls preventDefault on F5 / Ctrl+R, so it cannot
// steal a keystroke from a composition — and skipping it while composing would
// hand F5 back to the webview and throw the document away.
window.addEventListener("keydown", (e) => {
  if (import.meta.env.DEV) return;
  const reload = e.key === "F5" || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "r");
  if (reload) e.preventDefault();
}, true);

// file shortcuts (work everywhere, even mid-sketch)
window.addEventListener("keydown", (e) => {
  if (isImeComposing(e)) return; // the IME owns this keystroke
  if (!(e.ctrlKey || e.metaKey)) return;
  const k = e.key.toLowerCase();
  // Not from under a dialog, but still not the webview's either: see Ctrl+W.
  // The welcome screen is where New and Open belong, so it lets them through.
  if (isChoiceOpen() && openModalName() !== WELCOME_MODAL) {
    if (["n", "o", "w", "s", "e"].includes(k)) e.preventDefault();
    return;
  }
  if (k === "n") { e.preventDefault(); void newDocument(); }
  else if (k === "o") { e.preventDefault(); void openDoc(); }
  // preventDefault matters more here than elsewhere in this block: in a webview
  // Ctrl+W is "close the window", so without it the app would exit behind the
  // save prompt this is supposed to put up.
  else if (k === "w") { e.preventDefault(); void closeDoc(); }
  else if (k === "s" && e.shiftKey) { e.preventDefault(); void saveDocumentAs(store); }
  else if (k === "s") { e.preventDefault(); void saveDocument(store); }
  else if (k === "e") { e.preventDefault(); void exportModel(store, geometry); }
});

// --- helpers ---
function setStatus(text: string, cls: "" | "connected" | "error") {
  statusEl.textContent = text;
  delete statusEl.dataset.i18n; // the boot key no longer names this text
  statusEl.className = `status ${cls}`;
  // Breadcrumb the failures. Breadcrumbs used to cover toasts and window errors
  // only, and this banner is neither — so the 0.1.111 stall report ("one
  // operation stalled for over 60 s") arrived with no trace of the very message
  // that made the user file it. Errors only, and not the same one twice in a
  // row: "ready" fires on every rebuild and would flood a capped ring.
  if (cls === "error" && text && text !== lastStatusCrumb) {
    lastStatusCrumb = text;
    crumb(`[status] ${text}`);
  } else if (cls !== "error") {
    lastStatusCrumb = "";
  }
}
