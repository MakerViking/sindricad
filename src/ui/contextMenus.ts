// Viewport right-click: context-aware menus — one provider per target (datum
// plane / edge / face / whole body / empty space), all on the shared engine in
// ui/menu.ts. The viewport owns the click-vs-pan gesture (right button is
// camera pan) and fires onContextClick only for a genuine click; toolBusy
// gates it — an active tool (or sketch mode, which has its own canvas menu)
// owns the gesture.
import { openAppearancePanel } from "./appearancePanel";
import type { DocumentStore } from "../document/store";
import type { Viewport } from "../viewport/viewport";
import type { SketchMode } from "../sketch/sketchMode";
import type { MeasureTool } from "../features/measureTool";
import { BrowserTree, bodyColorMenuItems } from "./browserTree";
import type { Timeline } from "./timeline";
import { contextMenu, type CtxItem } from "./menu";
import { isInspectorEditable } from "./inspector";
import { allCommands } from "./commands";
import { FEATURE_META } from "./featureMeta";
import { keyHint } from "../input/shortcuts";
import { TOOL_BUSY_MESSAGE, CURVED_FACE_NOTE, CURVED_FACE_NOTE_PLANE } from "../features/featureStarters";
import { toast } from "./toast";
import { t } from "../i18n";
import type { Feature, PlaneDef, Selector } from "../types";
import type { EdgeHit, FaceHit } from "../viewport/picking";
import type { SplitSeed } from "../features/splitState";

export interface ContextMenusDeps {
  store: DocumentStore;
  viewport: Viewport;
  sketch: SketchMode;
  measure: MeasureTool;
  tree: BrowserTree;
  timeline: Timeline;
  exportBody: (bodyId: string, fmt: "stl" | "3mf") => void;
  toolBusy: () => boolean;
  setStatus: (text: string, cls: "" | "connected" | "error") => void;
  selectFeature: (id: string | null) => void;
  editFeature: (id: string) => void;
  featureForFace: (faceId: number) => string | null;
  deleteSelectedFace: () => boolean;
  syncDatumPlanes: () => void;
  datumPlaneDef: (f: Extract<Feature, { type: "datumPlane" }>) => PlaneDef;
  handleAction: (action: string) => void;
  getLastAction: () => string | null;
  setLastAction: (action: string) => void;
  startSplit: (seed?: SplitSeed) => void;
  startMirror: (planeId?: string) => Promise<void>;
  offsetPlaneFromFace: (face: PlaneDef, anchor?: Selector) => void;
  copySketchToPlane: (sketchId: string) => void;
  /** "Copy sketch": the whole sketch onto the clipboard (sketchClip.ts) */
  copySketch: (sketchId: string) => void;
  moveSketchPlane: (sketchId: string) => void;
  /** "Update Import from Source…" on an import's Timeline chip
   *  (src/io/importUpdate.ts). Optional: a harness without it shows no item. */
  updateImport?: (featureId: string) => void;
}

export function createContextMenus(deps: ContextMenusDeps) {
  const {
    store,
    viewport,
    sketch,
    measure,
    tree,
    timeline,
    exportBody,
    toolBusy,
    setStatus,
    selectFeature,
    editFeature,
    featureForFace,
    deleteSelectedFace,
    syncDatumPlanes,
    datumPlaneDef,
    handleAction,
    getLastAction,
    setLastAction,
    startSplit,
    startMirror,
    offsetPlaneFromFace,
    copySketchToPlane,
    copySketch,
    moveSketchPlane,
    updateImport,
  } = deps;

  /** Wrap a menu item that starts a tool or mutates the DOCUMENT: the click runs
   *  when the item is chosen, not when the menu opened, and a keyboard shortcut
   *  may have started a tool in between. Refusals are reported, never silent.
   *  Display-only items (hide/isolate/color/rename) stay unwrapped on purpose —
   *  the browser tree's eye toggles are likewise always available, even mid-tool. */
  function unlessBusy(fn: () => void): () => void {
    return () => {
      if (toolBusy()) {
        setStatus(TOOL_BUSY_MESSAGE, "");
        return;
      }
      fn();
    };
  }

  function openDatumMenu(x: number, y: number, datumId: string) {
    const f = store.document.features.find(
      (ft): ft is Extract<Feature, { type: "datumPlane" }> => ft.id === datumId && ft.type === "datumPlane",
    );
    selectFeature(datumId); // same as clicking it — the menu acts on a visible selection
    contextMenu(x, y, [
      // Opens Split Body with this plane as the tool. It used to be "Cut all
      // bodies", which cut every visible body the moment it was clicked, with
      // no way to say which: on an imported assembly that is hundreds of
      // bodies for one click.
      { label: t("context.splitWithPlane"), onClick: unlessBusy(() => { setLastAction("split"); startSplit({ planeId: datumId }); }) },
      { label: t("context.mirrorAcrossPlane"), onClick: unlessBusy(() => { setLastAction("mirror"); void startMirror(datumId); }) },
      // enter BY ID: the def is only the cached placement, so passing the datum
      // id too is what makes the sketch follow later edits to its offset
      { label: t("context.sketchOnPlane"), disabled: !f, onClick: unlessBusy(() => { if (f) sketch.enter(datumPlaneDef(f), store, undefined, f.id); }) },
      { label: t("context.offsetPlane"), disabled: !f, onClick: unlessBusy(() => { if (f) offsetPlaneFromFace(datumPlaneDef(f)); }) },
      { separator: true, label: "" },
      { label: t("context.hidePlane"), onClick: () => { store.setPlaneVisibility(datumId, false); syncDatumPlanes(); tree.refresh(); } },
      { label: t("context.deletePlane"), danger: true, onClick: unlessBusy(() => { store.removeFeature(datumId); selectFeature(null); }) },
    ]);
  }

  function openEdgeMenu(x: number, y: number, hit: EdgeHit) {
    contextMenu(x, y, [
      // routed through handleAction so "Repeat <command>" records them
      { label: t("tool.fillet"), shortcut: keyHint("fillet"), onClick: unlessBusy(() => { viewport.selectOnlyEdge(hit.edge); handleAction("fillet"); }) },
      { label: t("tool.chamfer"), shortcut: keyHint("chamfer"), onClick: unlessBusy(() => { viewport.selectOnlyEdge(hit.edge); handleAction("chamfer"); }) },
      { separator: true, label: "" },
      { label: t("context.measureFromHere"), shortcut: keyHint("measure"), onClick: unlessBusy(() => { setLastAction("measure"); measure.startWith(hit); }) },
      // the body this edge belongs to; absent only for an orphan edge
      ...(hit.edge.body
        ? [{ label: t("context.findInBrowser"), onClick: () => findInBrowser(hit.edge.body!) }]
        : []),
    ]);
  }

  function openFaceMenu(x: number, y: number, hit: FaceHit) {
    const plane = viewport.pickFacePlane(x, y);
    // The reference that makes a sketch/datum built here FOLLOW this face on
    // later rebuilds (GH #52). Null on a curved face — `plane` is still a
    // perfectly good tangent to draw on, so the entries stay enabled and the
    // click says so instead (CURVED_FACE_NOTE), matching the ribbon's own pick.
    const anchor = plane ? viewport.faceAnchor(x, y, plane) : null;
    const noteIfUnanchored = (note: string) => { if (plane && !anchor) toast(note, { kind: "warning" }); };
    const bodyId = viewport.faceIdToBodyId(hit.faceId);
    const ownerId = featureForFace(hit.faceId);
    const owner = ownerId ? store.document.features.find((f) => f.id === ownerId) : undefined;
    const ownerLabel = owner ? (FEATURE_META[owner.type as keyof typeof FEATURE_META]?.label ?? owner.type) : "";
    const items: CtxItem[] = [
      { label: t("context.pressPullFace"), shortcut: keyHint("presspull"), onClick: unlessBusy(() => { viewport.selectOnlyFace(hit.faceId); handleAction("presspull"); }) },
      { label: t("context.sketchOnFace"), shortcut: keyHint("sketch"), disabled: !plane, onClick: unlessBusy(() => { if (plane) { noteIfUnanchored(CURVED_FACE_NOTE); sketch.enter(plane, store, undefined, undefined, anchor ?? undefined); } }) },
      { label: t("context.measureFromHere"), shortcut: keyHint("measure"), onClick: unlessBusy(() => { setLastAction("measure"); measure.startWith(hit); }) },
      { separator: true, label: "" },
      {
        label: t("context.selectCoplanar"),
        onClick: unlessBusy(() => {
          const n = viewport.selectCoplanarFaces(hit.faceId);
          setStatus(t("context.selectedCoplanar", { count: n }), "");
        }),
      },
      { label: t("context.offsetPlaneFromFace"), shortcut: keyHint("offset-plane"), disabled: !plane, onClick: unlessBusy(() => { if (plane) { noteIfUnanchored(CURVED_FACE_NOTE_PLANE); offsetPlaneFromFace(plane, anchor ?? undefined); } }) },
      // In Faces mode this IS the right-click on a body, so it offers the
      // body's own Split Body, with the body the face belongs to filled in, and
      // Separate and Merge on that body, as the body menu does.
      ...(bodyId
        ? [
            { label: t("context.splitBody"), shortcut: keyHint("split"), onClick: unlessBusy(() => { setLastAction("split"); startSplit({ bodies: [bodyId] }); }) },
            separateItem(bodyId),
            // this body alone, like the Split Body above: a face menu is not
            // opened over a body selection
            mergeItem([bodyId]),
          ]
        : []),
      { separator: true, label: "" },
      ...(owner
        ? [{ label: t(isInspectorEditable(owner.type, owner) ? "context.editFeature" : "context.selectFeature", { name: ownerLabel }), onClick: unlessBusy(() => editFeature(owner.id)) }]
        : []),
      ...(bodyId
        ? [
            { label: t("context.findInBrowser"), onClick: () => findInBrowser(bodyId) },
            // the feature that last shaped THIS face (the same owner "Edit …"
            // above names); absent when the build carried no provenance
            ...(ownerId ? [{ label: t("context.findInTimeline"), onClick: () => findInTimeline(ownerId) }] : []),
            { label: t("context.hideBody"), onClick: () => hideBody(bodyId) },
            { label: t("context.isolateBody"), onClick: () => isolateBody(bodyId) },
          ]
        : []),
      { separator: true, label: "" },
      { label: t("context.deleteFaceHeal"), danger: true, onClick: unlessBusy(() => { viewport.selectOnlyFace(hit.faceId); deleteSelectedFace(); }) },
    ];
    contextMenu(x, y, items);
  }

  /** Select the body and show its row in the Browser (opening whatever folds
   *  hide it). Works from a FACE too: the row is the body the face belongs to. */
  function findInBrowser(bodyId: string) {
    viewport.setSelectedBodies([bodyId]);
    tree.reveal(bodyId);
  }

  /** Select a feature and show its chip in the Timeline. */
  function findInTimeline(featureId: string) {
    selectFeature(featureId);
    timeline.reveal(featureId);
  }


  /** Export ▸ STL… / 3MF… for one body. Shared by the viewport's body menu and
   *  the Browser's body rows, so both offer the same thing. */
  function exportBodyItem(bodyId: string): CtxItem {
    return {
      label: t("context.exportBody"),
      children: [
        { label: t("context.exportStl"), onClick: unlessBusy(() => exportBody(bodyId, "stl")) },
        { label: t("context.export3mf"), onClick: unlessBusy(() => exportBody(bodyId, "3mf")) },
      ],
    };
  }

  /** Separate into bodies: one body per piece that does not touch the others. */
  function separateItem(bodyId: string): CtxItem {
    return { label: t("context.separateBody"), onClick: unlessBusy(() => store.separateBody(bodyId)) };
  }

  /** Merge into one solid: Separate's opposite, for an import made of
   *  overlapping solids and loose surfaces that exports as a broken STL. One
   *  merge per body in `bodies`, each body's solids into a solid of its own:
   *  with more than one the label says so, since "Merge into one solid" over a
   *  selection reads like Combine. */
  function mergeItem(bodies: readonly string[]): CtxItem {
    const label = bodies.length > 1 ? t("context.mergeSolidsEach", { count: bodies.length }) : t("context.mergeSolids");
    return { label, onClick: unlessBusy(() => store.mergeSolids(bodies)) };
  }

  /** The bodies a body's menu acts on: the selection it was opened over when
   *  the body is part of it, else the body alone, the way Move and Combine act
   *  on the selection. */
  /** Drop one body from the selection, keeping the rest (see bodyColorMenuItems). */
  function deselectBody(bodyId: string): void {
    const sel = viewport.getSelectedBodies();
    if (sel.includes(bodyId)) viewport.setSelectedBodies(sel.filter((id) => id !== bodyId));
  }

  /** Appearance… for this body, or the whole selection it is part of. The
   *  bodies are deselected as the panel opens: the selection paint covers a
   *  whole body, and the look being picked would sit hidden under it. */
  function appearanceItem(bodyId: string): CtxItem {
    return {
      label: t("context.appearance"),
      onClick: () => {
        const ids = actedOn(bodyId);
        viewport.setSelectedBodies(viewport.getSelectedBodies().filter((id) => !ids.includes(id)));
        // the name the Browser shows: the user's own, else the build's ("Box")
        const built = (id: string) => store.buildState.result?.bodies?.find((b) => b.id === id)?.name;
        openAppearancePanel({ store, bodyIds: ids, bodyName: (id) => store.bodyName(id) ?? built(id) ?? id });
      },
    };
  }

  function actedOn(bodyId: string): string[] {
    const sel = viewport.getSelectedBodies();
    return sel.includes(bodyId) ? sel : [bodyId];
  }

  /** Split Body with this body in the Body field — or, when the body is part
   *  of a multi-selection, with all of them (actedOn). */
  function splitItem(bodyId: string): CtxItem {
    return {
      label: t("context.splitBody"),
      shortcut: keyHint("split"),
      onClick: unlessBusy(() => {
        setLastAction("split"); // "Repeat Split Body", like the menu items routed through handleAction
        startSplit({ bodies: actedOn(bodyId) });
      }),
    };
  }

  /** The body actions the Browser adds to a body row's menu (its Color, Rename
   *  and Delete are its own): export it, or single it out. Built when the row
   *  renders, and the Browser re-renders on every change of the body selection
   *  (onBodySelectionChange), so the selection read here is the current one. */
  function bodyActions(bodyId: string): CtxItem[] {
    return [
      appearanceItem(bodyId),
      exportBodyItem(bodyId),
      splitItem(bodyId),
      separateItem(bodyId),
      mergeItem(actedOn(bodyId)),
      { separator: true, label: "" },
      { label: t("context.isolateBody"), onClick: () => isolateBody(bodyId) },
      { label: t("context.showAllBodies"), shortcut: keyHint("show-all-bodies"), onClick: () => handleAction("show-all-bodies") },
      { separator: true, label: "" },
    ];
  }

  /** What a sketch's right-click adds, in the Browser and on its Timeline
   *  chip alike: copy it to the clipboard (to paste into a sketch here or in
   *  another window), copy it onto another plane, or move the plane it sits
   *  on. Copy sketch only reads the document, so it is not refused mid-tool,
   *  and it runs inside the click: the system clipboard wants the gesture. */
  function sketchActions(sketchId: string): CtxItem[] {
    return [
      { label: t("context.copySketch"), onClick: () => copySketch(sketchId) },
      { label: t("context.copySketchToPlane"), onClick: unlessBusy(() => copySketchToPlane(sketchId)) },
      { label: t("context.moveSketchPlane"), onClick: unlessBusy(() => moveSketchPlane(sketchId)) },
    ];
  }

  /** What a Timeline chip's right-click adds for its feature: a sketch's
   *  actions, an import's update, nothing for anything else. */
  function featureActions(featureId: string): CtxItem[] {
    const f = store.document.features.find((x) => x.id === featureId);
    if (f?.type === "sketch") return sketchActions(featureId);
    if (f?.type === "import" && updateImport) {
      return [{ label: t("file.importUpdate.menu"), onClick: unlessBusy(() => updateImport(featureId)) }];
    }
    return [];
  }

  function openBodyMenu(x: number, y: number, bodyId: string) {
    if (!viewport.getSelectedBodies().includes(bodyId)) viewport.setSelectedBodies([bodyId]);
    contextMenu(x, y, [
      // routed through handleAction so "Repeat <command>" records them
      { label: t("tool.move"), shortcut: keyHint("move"), onClick: unlessBusy(() => handleAction("move")) },
      { label: t("context.combineWith"), shortcut: keyHint("combine"), onClick: unlessBusy(() => handleAction("combine")) },
      splitItem(bodyId),
      { label: t("context.properties"), onClick: unlessBusy(() => handleAction("properties")) },
      exportBodyItem(bodyId),
      separateItem(bodyId),
      mergeItem(actedOn(bodyId)),
      { label: t("context.findInBrowser"), onClick: () => findInBrowser(bodyId) },
      { separator: true, label: "" },
      { label: t("context.hideBody"), onClick: () => hideBody(bodyId) },
      { label: t("context.isolateBody"), onClick: () => isolateBody(bodyId) },
      { label: t("context.showAllBodies"), shortcut: keyHint("show-all-bodies"), onClick: () => handleAction("show-all-bodies") },
      { separator: true, label: "" },
      { label: t("context.renameEllipsis"), onClick: () => tree.beginRename(bodyId) },
      { label: t("context.color"), children: bodyColorMenuItems(store, bodyId, deselectBody) },
      appearanceItem(bodyId),
      { separator: true, label: "" },
      { label: t("context.removeBody"), danger: true, onClick: unlessBusy(() => store.removeBody(bodyId)) },
    ]);
  }

  // "Repeat <last command>" (Onshape-style): the empty-space menu re-runs the last
  // real command. Navigation / view / file actions aren't commands you repeat, so
  // they don't overwrite it.
  function actionLabel(id: string): string {
    return allCommands().find((c) => c.id === id)?.label ?? id;
  }

  function openEmptyMenu(x: number, y: number) {
    const lastAction = getLastAction();
    contextMenu(x, y, [
      {
        label: lastAction ? t("context.repeat", { command: actionLabel(lastAction) }) : t("context.repeatLast"),
        disabled: !lastAction,
        onClick: () => { if (lastAction) handleAction(lastAction); },
      },
      { separator: true, label: "" },
      { label: t("context.fitView"), shortcut: keyHint("fit"), onClick: () => handleAction("fit") },
      {
        label: t("context.look"),
        children: [
          { label: t("context.view.isometric"), onClick: () => handleAction("iso") },
          { label: t("context.view.top"), onClick: () => handleAction("top") },
          { label: t("context.view.front"), onClick: () => handleAction("front") },
          { label: t("context.view.right"), onClick: () => handleAction("right") },
        ],
      },
      { label: t("context.showAllBodies"), shortcut: keyHint("show-all-bodies"), onClick: () => handleAction("show-all-bodies") },
      { separator: true, label: "" },
      { label: t("common.undo"), shortcut: "Ctrl+Z", disabled: !store.canUndo, onClick: () => store.undo() },
      { label: t("common.redo"), shortcut: "Ctrl+Y", disabled: !store.canRedo, onClick: () => store.redo() },
    ]);
  }

  function hideBody(id: string) {
    store.setBodyVisibility(id, false);
    tree.refresh();
  }

  /** Show only this body (Onshape "Isolate"): hide every other body — one batched
   *  store update, ONE re-render. Undo is "Show all bodies" (Shift+H / the menus). */
  function isolateBody(id: string) {
    store.setBodiesVisibility(new Map((store.buildState.result?.bodies ?? []).map((b) => [b.id, b.id === id])));
    tree.refresh();
  }

  function openCanvasMenu(x: number, y: number) {
    if (toolBusy()) return;
    // a construction plane wins where its quad is exposed (same order as click-select)
    const datumId = viewport.pickDatumAt(x, y);
    if (datumId) return openDatumMenu(x, y, datumId);
    if (viewport.selecting === "bodies") {
      // plain mesh raycast (no edge priority) — must agree with left-click select,
      // else right-clicking on/near any edge of a body misses the body menu
      const bodyId = viewport.bodyIdAt(x, y);
      return bodyId ? openBodyMenu(x, y, bodyId) : openEmptyMenu(x, y);
    }
    const hit = viewport.pickEntity(x, y);
    if (hit?.kind === "edge") return openEdgeMenu(x, y, hit);
    if (hit?.kind === "face") return openFaceMenu(x, y, hit);
    openEmptyMenu(x, y);
  }

  return { openDatumMenu, openEdgeMenu, openFaceMenu, openBodyMenu, openEmptyMenu, openCanvasMenu, bodyActions, sketchActions, featureActions };
}

export type ContextMenus = ReturnType<typeof createContextMenus>;
