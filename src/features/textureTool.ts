// Texture tool: printed surface texture (knurl/hex/waves/ribs/voronoi/noise/image
// heightmap). Unlike Fillet/Chamfer/Press-Pull, this tool has NO drag gizmo — it
// rides the ambient viewport selection (click / Ctrl-click toggles faces, or a
// whole body in Bodies mode) and drives a docked TexturePanel for the kind +
// numeric knobs. An rAF tick diffs the ambient selection each frame (rather than
// hijacking viewport.onSelectionChange, which main.ts owns) and refreshes the
// panel's summary line + live preview when it changes. The preview is the REAL
// sidecar-computed displacement at viewport density, debounced like Fillet/
// PressPull (store.setPreview()/setEditPreview()). Commit promotes the preview
// to a real feature (records undo); Esc (via the panel) or Cancel reverts.

import type { Viewport } from "../viewport/viewport";
import type { DocumentStore } from "../document/store";
import type { Feature, Num, Selector } from "../types";
import { TexturePanel, ANGLE_KINDS, SEED_KINDS, type TextureMode, type TextureValues } from "./texturePanel";
import { setPrompt } from "../ui/prompt";
import { t } from "../i18n";
import { isImeComposing } from "../ui/focus";

// Warm texture ticks are ~10-70ms sidecar-side (geometry-skeleton cache), so a
// short debounce keeps scrubbing responsive while still coalescing keystrokes.
const PREVIEW_DEBOUNCE_MS = 150;

const defaultValues = (): TextureValues => ({
  kind: "knurl",
  depth: 0.4,
  scale: 2,
  angle: 0,
  offset: 0,
  sharpness: 0.5,
  profile: "facet",
  boundaryInset: 0,
  direction: "out",
  seed: 1,
  invert: false,
});

const pickPrompt = () => t("feature.texture.pickPrompt");

function sameSet<T>(a: T[], b: T[]): boolean {
  if (a.length !== b.length) return false;
  const s = new Set(b);
  return a.every((x) => s.has(x));
}

export class TextureTool {
  active = false;
  private mode: TextureMode = "faces";
  private values: TextureValues = defaultValues();
  private previewId = "";
  private onDone: ((id: string | null) => void) | null = null;

  // --- edit mode (re-opening a committed texture) ---
  private editId: string | null = null;
  private savedFaceSelectors: Selector[] = [];
  private savedBodyId: string | null = null;
  private awaitingRollback = false;
  private unsubBuild: (() => void) | null = null;
  // set when Apply was clicked mid-rebuild; tick() retries commit() once
  // store.buildState.building clears (see commit()'s building gate).
  private pendingCommit = false;
  // Snapshot of WHAT was targeted at the moment Apply was clicked (while
  // deferred). buildFeature() normally reads the live ambient selection, but
  // the viewport keeps taking clicks while "waiting to apply" is shown, so by
  // the time the rebuild lands and tick() retries, the live selection (or even
  // this.mode) may no longer be what the user clicked Apply on. Non-null
  // pendingMode means "resolve against this snapshot, not the live selection".
  private pendingMode: TextureMode | null = null;
  private pendingFaceIds: number[] = [];
  private pendingBodyId: string | null = null;

  // --- ambient-selection diffing (rAF tick, not viewport.onSelectionChange —
  // that single callback slot belongs to main.ts) ---
  private lastFaceIds: number[] = [];
  private lastBodyIds: string[] = [];
  // Each face's selector, kept from the FIRST build that saw the face. The
  // viewport mints a selector from the mesh on screen, and once the preview
  // lands that mesh is the DISPLACED one: re-minting at commit put the saved
  // point on a crest, |depth| off the B-rep face, where by:"nearest" can tie
  // with a small neighbour face and the saved texture fails as ambiguous. The
  // first build for a face always runs before that face is textured.
  private faceSelectors = new Map<number, Selector>();
  private raf = 0;
  private boundTick: () => void;
  private previewDebounce = 0;
  // setModel() clears the ambient selection on every rebuild — including the
  // tool's OWN preview rebuilds. Membership IS the ambient selection here, so
  // a landed preview would silently empty it (and Apply would no-op). A
  // build-completion flag lets the next tick tell "rebuild wiped it" (restore
  // the members) from "the user clicked empty space" (legit deselect-all).
  private rebuildLanded = false;

  private panel = new TexturePanel();

  // Esc lives on the TOOL, not the panel: the tool is active from the moment the
  // edit path starts rolling the model back (before any panel exists) until
  // cleanup, and a commit the tool refuses leaves it active with the panel still
  // up. Anything narrower leaves a window where main.ts's Esc handlers are all
  // gated off by toolBusy() and the user has no way out at all.
  private escHandler = (e: KeyboardEvent) => {
    // Escape cancels an IME conversion, not the tool. A composition can be open
    // over this panel's numeric fields (a Japanese IME types fullwidth digits).
    if (!this.active || e.key !== "Escape" || isImeComposing(e)) return;
    e.preventDefault();
    e.stopPropagation();
    this.cancel();
  };

  constructor(
    private viewport: Viewport,
    private store: DocumentStore,
  ) {
    this.boundTick = () => this.tick();
  }

  private listenForEscape() {
    document.addEventListener("keydown", this.escHandler, true);
  }

  start(onDone: (id: string | null) => void) {
    if (this.active) return;
    this.active = true;
    this.onDone = onDone;
    this.editId = null;
    this.previewId = this.store.nextId();
    this.values = defaultValues();
    // don't clobber the mode the user's already browsing in (e.g. came from
    // Select: Bodies with something pre-selected)
    this.mode = this.viewport.selecting === "bodies" ? "body" : "faces";
    this.viewport.setSelectionMode(this.mode === "body" ? "bodies" : "faces");
    this.lastFaceIds = [];
    this.lastBodyIds = [];
    this.rebuildLanded = false;
    this.faceSelectors.clear();
    this.unsubBuild = this.store.onBuild((s) => {
      if (!s.building && s.result) this.rebuildLanded = true;
    });
    this.openPanel(false);
    setPrompt(pickPrompt());
    this.listenForEscape();
    this.raf = requestAnimationFrame(this.boundTick);
  }

  /** Re-open a committed texture for editing: the model rolls back to just
   *  before the feature, its saved member faces/body are re-selected in the
   *  ambient selection (best-effort — a stale reference just shows as an empty
   *  selection, the same way a moved fillet edge can miss), the panel seeds from
   *  the saved values, and commit REPLACES the feature in place (same id, one
   *  undo step). Returns false when a numeric field holds a parameter
   *  expression (not tool-editable) — the caller falls back to the inspector. */
  startEdit(featureId: string, onDone: (id: string | null) => void): boolean {
    if (this.active) return false;
    const f = this.store.document.features.find((x) => x.id === featureId);
    if (!f || f.type !== "texture") return false;
    const numeric = [f.depth, f.scale, f.angle, f.offset, f.sharpness, f.boundaryInset, f.seed];
    if (numeric.some((v) => v !== undefined && typeof v !== "number")) return false; // parameter — inspector's job
    const fields = ["depth", "scale", "angle", "offset", "sharpness", "boundaryInset", "seed"];
    if (fields.some((field) => this.store.isParamBound({ kind: "feature", feature: f.id, field })))
      return false; // parameter-driven field — inspector's job

    this.active = true;
    this.onDone = onDone;
    this.editId = featureId;
    this.previewId = featureId; // keep the SAME id through preview and commit
    this.mode = f.faces ? "faces" : "body";
    this.savedFaceSelectors = f.faces ? (Array.isArray(f.faces) ? f.faces : [f.faces]) : [];
    this.savedBodyId = f.body ?? null;
    this.values = {
      kind: f.kind,
      depth: (f.depth as number) ?? 0.4,
      scale: (f.scale as number) ?? 2,
      angle: (f.angle as number) ?? 0,
      offset: (f.offset as number) ?? 0,
      sharpness: (f.sharpness as number) ?? 0.5,
      profile: f.profile ?? "facet",
      boundaryInset: (f.boundaryInset as number) ?? 0,
      direction: f.direction ?? "out",
      seed: (f.seed as number) ?? 1,
      invert: f.invert ?? false,
      ...(f.imagePath ? { imagePath: f.imagePath } : {}),
      ...(typeof f.colorSlot === "number" ? { colorSlot: f.colorSlot } : {}),
    };
    this.awaitingRollback = true;
    this.lastFaceIds = [];
    this.lastBodyIds = [];
    this.faceSelectors.clear();
    this.viewport.setSelectionMode(this.mode === "body" ? "bodies" : "faces");
    setPrompt(t("feature.rollingBack"));

    // A build already in flight when the edit opens settles FIRST, with this
    // texture still in it: seeded from that one, the saved faces were looked up
    // on the displaced mesh and their points re-minted off it. So the roll-back
    // is told apart by its epoch, read before it is asked for, as in
    // edgeFeatureTool.
    const from = this.store.buildEpoch;
    this.store.beginEditPreview(featureId);
    this.listenForEscape();
    this.unsubBuild = this.store.onBuild((s) => {
      if (s.building || !s.result) return;
      if (this.awaitingRollback) {
        if (this.store.buildEpoch === from) return;
        this.awaitingRollback = false;
        this.seedSelectionFromSaved();
        this.openPanel(true);
        setPrompt(pickPrompt());
        this.pushPreview();
        this.raf = requestAnimationFrame(this.boundTick);
      } else {
        this.rebuildLanded = true; // an edit-preview rebuild wipes the selection too
      }
    });
    return true;
  }

  /** Re-select the saved member faces/body in the ambient selection so the
   *  drag-free "membership" (which IS the ambient selection for this tool)
   *  starts where the committed feature left off. Best-effort: a face whose
   *  saved point no longer matches anything within tolerance is just not
   *  re-highlighted (same risk a moved fillet edge accepts on re-anchor). */
  private seedSelectionFromSaved() {
    if (this.mode === "body") {
      if (this.savedBodyId) this.viewport.setSelectedBodies([this.savedBodyId]);
    } else {
      const ids: number[] = [];
      // the saved point was minted from the DISPLACED preview mesh, so on the
      // rolled-back (undisplaced) model it floats up to depth+offset off the
      // surface — tell the matcher to expect that.
      const off = Math.abs(this.values.depth) + Math.abs(this.values.offset);
      for (const sel of this.savedFaceSelectors) {
        if (!("point" in sel)) continue;
        const fid = this.viewport.faceIdNear(sel.point as [number, number, number], off);
        if (fid != null) ids.push(fid);
      }
      this.viewport.selectFaces(ids);
    }
  }

  private openPanel(editing: boolean) {
    this.panel.show(
      { editing, mode: this.mode, summary: this.currentSummary(), initial: this.values, palette: this.store.colorPalette },
      {
        onCommit: (v) => { this.values = v; this.commit(); },
        onCancel: () => this.cancel(),
        onChange: (v) => { this.values = v; this.pushPreview(); },
        onModeChange: (m) => this.setMode(m),
      },
    );
  }

  private setMode(m: TextureMode) {
    if (this.mode === m) return;
    this.mode = m;
    // switching clears the OTHER kind of selection (setSelectionMode's job), so
    // the member set for the new mode always starts empty, not a stale mix.
    this.viewport.setSelectionMode(m === "body" ? "bodies" : "faces");
    this.lastFaceIds = [];
    this.lastBodyIds = [];
    this.panel.setMode(m);
    this.refreshSummary();
    this.pushPreview();
  }

  /** rAF tick: diff the ambient selection (not viewport.onSelectionChange —
   *  that single slot belongs to main.ts) and refresh the panel + preview when
   *  it moves, so clicking faces in the viewport feels live. */
  private tick() {
    if (!this.active) return;
    if (this.awaitingRollback) {
      this.raf = requestAnimationFrame(this.boundTick);
      return;
    }
    // A rebuild in flight is not the user's doing, so the selection must not be
    // read as intent until it lands. The progressive renderer installs a FRESH
    // Highlighter per installment (adoptProgressiveView, once at stream begin and
    // again for EVERY appended chunk), and a new Highlighter starts with an empty
    // selectedFaces — so the ambient selection is dropped several times before
    // `onBuild` ever fires. `rebuildLanded` cannot cover that on its own: it is
    // set only on a COMPLETED build, i.e. after a tick has already seen the empty
    // selection, concluded the user deselected, and thrown away lastFaceIds. That
    // is the "click a face, it highlights for a frame, then clears itself" bug.
    if (this.store.buildState.building) {
      this.raf = requestAnimationFrame(this.boundTick);
      return;
    }
    if (this.pendingCommit) {
      this.pendingCommit = false;
      this.commit();
      return;
    }
    if (this.mode === "faces") {
      const cur = this.viewport.getSelectedFaceIds();
      // a rebuild (our own preview landing, usually) wiped the selection — the
      // members are still the tool's; restore them instead of treating the
      // wipe as a user deselect. Face ids are stable here: displacement never
      // adds or removes B-rep faces.
      if (this.rebuildLanded) {
        this.rebuildLanded = false;
        if (!cur.length && this.lastFaceIds.length) {
          this.viewport.selectFaces(this.lastFaceIds);
          this.raf = requestAnimationFrame(this.boundTick);
          return;
        }
      }
      if (!sameSet(cur, this.lastFaceIds)) {
        this.lastFaceIds = cur;
        this.refreshSummary();
        this.pushPreview();
      }
    } else {
      const cur = this.viewport.getSelectedBodies();
      if (this.rebuildLanded) {
        this.rebuildLanded = false;
        if (!cur.length && this.lastBodyIds.length) {
          this.viewport.setSelectedBodies(this.lastBodyIds);
          this.raf = requestAnimationFrame(this.boundTick);
          return;
        }
      }
      if (!sameSet(cur, this.lastBodyIds)) {
        this.lastBodyIds = cur;
        this.refreshSummary();
        this.pushPreview();
      }
    }
    this.raf = requestAnimationFrame(this.boundTick);
  }

  private currentSummary(): string {
    if (this.mode === "body") {
      const ids = this.viewport.getSelectedBodies();
      const id = ids[0];
      if (!id) return t("feature.texture.summary.bodyNone");
      const b = (this.store.buildState.result?.bodies ?? []).find((x) => x.id === id);
      const name = this.store.bodyName(id) ?? b?.name ?? id;
      return ids.length > 1
        ? t("feature.texture.summary.bodyMany", { name, count: ids.length })
        : t("feature.texture.summary.body", { name });
    }
    const n = this.viewport.getSelectedFaceIds().length;
    return n ? t("feature.texture.summary.faces", { count: n }) : t("feature.texture.summary.facesNone");
  }

  private refreshSummary() {
    this.panel.setSummary(this.currentSummary());
  }

  /** Live preview: every change (selection or params, any kind) debounces into
   *  the same sidecar-preview pipeline Fillet/PressPull use — the REAL
   *  displaced mesh at viewport density, ~half a second behind the slider.
   *  (A GPU vertex-shader preview was tried and dropped: it can only move
   *  vertices that already exist — invisible on a 2-triangle flat face — and
   *  without normal recomputation the shading never changes, so even dense
   *  meshes barely showed it.) An empty selection cancels any pending preview
   *  and clears an uncommitted one. */
  private pushPreview() {
    if (this.hasTarget()) {
      this.schedulePreview();
      return;
    }
    if (this.previewDebounce) {
      clearTimeout(this.previewDebounce);
      this.previewDebounce = 0;
    }
    if (!this.editId) this.store.setPreview(null);
  }

  private hasTarget(): boolean {
    if (this.mode === "body") return this.viewport.getSelectedBodies().length > 0;
    return this.viewport.getSelectedFaceIds().length > 0;
  }

  private schedulePreview() {
    if (this.previewDebounce) clearTimeout(this.previewDebounce);
    this.previewDebounce = window.setTimeout(() => {
      this.previewDebounce = 0;
      const feature = this.buildFeature();
      if (this.editId) this.store.setEditPreview(feature);
      else this.store.setPreview(feature);
    }, PREVIEW_DEBOUNCE_MS);
  }

  /** kind-specific extra fields — only the ones that apply to the chosen kind,
   *  so the emitted JSON stays a clean match for the sidecar's per-kind reader
   *  instead of every kind carrying every other kind's leftover defaults. */
  private kindFields(v: TextureValues): Partial<Record<string, Num | boolean | string>> {
    const extra: Partial<Record<string, Num | boolean | string>> = {};
    if (v.offset) extra.offset = v.offset;
    // profile applies to EVERY kind, and is written out explicitly rather than
    // relying on the sidecar default so a saved document says what it is
    extra.profile = v.profile;
    if (v.boundaryInset) extra.boundaryInset = v.boundaryInset;
    if (ANGLE_KINDS.has(v.kind) && v.angle) extra.angle = v.angle;
    // direction is generic in the sidecar — it transforms the height field
    // (out = h, in = h-1, both = centred) rather than the pattern, so EVERY
    // kind honours it. It used to ride along with the angle, which left
    // noise/voronoi/image permanently embossing outward.
    extra.direction = v.direction;
    // sharpness shapes the lattice/wave kinds under either profile, and under
    // FACET it also drives the cellular wall width and the terrace count — so
    // voronoi/noise/image need it too, which they never used to get.
    if (ANGLE_KINDS.has(v.kind) || v.profile === "facet") {
      if (v.sharpness) extra.sharpness = v.sharpness;
    }
    if (SEED_KINDS.has(v.kind)) extra.seed = v.seed;
    if (v.kind === "image") {
      if (v.imagePath) extra.imagePath = v.imagePath;
      extra.invert = v.invert;
    }
    return extra;
  }

  private buildFeature(): Feature | null {
    const v = this.values;
    // A deferred commit (see commit()'s building gate) must resolve against
    // what was actually targeted when Apply was clicked, not the live ambient
    // selection — the viewport keeps taking face/body clicks while "waiting to
    // apply" is shown, and this.mode can also change (Faces<->Body) before the
    // retry fires. Consume the snapshot (if any) once, here.
    const usingSnapshot = this.pendingMode != null;
    const mode = this.pendingMode ?? this.mode;
    const snapshotFaceIds = this.pendingFaceIds;
    const snapshotBodyId = this.pendingBodyId;
    if (usingSnapshot) {
      this.pendingMode = null;
      this.pendingFaceIds = [];
      this.pendingBodyId = null;
    }
    const base = {
      id: this.previewId,
      type: "texture" as const,
      kind: v.kind,
      depth: v.depth,
      scale: v.scale,
      ...(v.colorSlot != null ? { colorSlot: v.colorSlot } : {}), // two-tone inlay slot (any kind)
      ...this.kindFields(v),
    };
    if (mode === "faces") {
      // Live path reads the ambient selection fresh (selectedFacesForPressPull,
      // as before); the deferred/snapshot path resolves the SAME face ids the
      // user had selected when Apply was clicked, via the live mesh (which by
      // retry time is the clean, undisplaced one — see commit()'s comment).
      const sel = usingSnapshot
        ? this.viewport.selectorsForFaceIds(snapshotFaceIds)
        : this.viewport.selectedFacesForPressPull();
      if (!sel || !sel.faceIds.length) return null;
      // Bind the target body. Without it the sidecar falls back to the ACTIVE
      // (last-created) body and resolves the face selector against the wrong
      // shape — so with >1 body the texture lands on a random face of the last
      // body, not the one clicked. A texture applies to a single body, so if the
      // selection spans bodies keep only faces on the bound (first) one rather
      // than silently resolving the rest against the wrong shape.
      const body = sel.bodyId ?? undefined;
      const pinned = sel.faceIds.map((fid, i) => {
        if (!this.faceSelectors.has(fid)) this.faceSelectors.set(fid, sel.selectors[i]!);
        return this.faceSelectors.get(fid)!;
      });
      const selectors = body
        ? pinned.filter((_, i) => this.viewport.faceIdToBodyId(sel.faceIds[i]!) === body)
        : pinned;
      if (!selectors.length) return null;
      return { ...base, ...(body ? { body } : {}), faces: selectors.length === 1 ? selectors[0]! : selectors } as Feature;
    }
    const body = usingSnapshot ? snapshotBodyId : this.viewport.getSelectedBodies()[0];
    if (!body) return null;
    return { ...base, body } as Feature;
  }

  private commit() {
    if (!this.active) return;
    // A rebuild in flight means the mesh on screen may already be our own
    // stale displaced preview (e.g. right after a Body->Faces mode switch,
    // before the clearing rebuild lands) — buildFeature() would pin a
    // face's selector from that crest, |depth| off the real B-rep face,
    // FOREVER (faceSelectors only mints on first sighting, and this commit
    // call both mints and saves in the same breath, with no later call to
    // heal it). Defer instead: tick() already polls building every frame,
    // so retry once it clears.
    if (this.store.buildState.building) {
      // This branch only runs from an explicit Apply click (tick()'s own
      // retry never calls commit() while building is true), so it's safe to
      // always re-snapshot here: each click re-captures the CURRENT target,
      // overwriting any earlier one still waiting on the same in-flight build.
      this.pendingMode = this.mode;
      this.pendingFaceIds = this.mode === "faces" ? this.viewport.getSelectedFaceIds() : [];
      this.pendingBodyId = this.mode === "body" ? (this.viewport.getSelectedBodies()[0] ?? null) : null;
      this.pendingCommit = true;
      setPrompt(t("feature.texture.waitingToApply"));
      return;
    }
    const mode = this.pendingMode ?? this.mode; // buildFeature() consumes the snapshot
    const feature = this.buildFeature();
    if (!feature) {
      setPrompt(
        mode === "faces"
          ? t("feature.texture.noFaces")
          : t("feature.texture.noBody"),
      );
      return;
    }
    if (this.editId) {
      const id = this.editId;
      this.store.endEditPreview(false); // replaceFeature triggers the rebuild
      this.store.replaceFeature(id, feature);
    } else {
      this.store.setPreview(null);
      this.store.addFeature(feature);
    }
    const id = feature.id;
    this.cleanup();
    this.onDone?.(id);
  }

  cancel() {
    if (!this.active) return;
    if (this.editId) this.store.endEditPreview();
    else this.store.setPreview(null);
    this.cleanup();
    this.onDone?.(null);
  }

  private cleanup() {
    document.removeEventListener("keydown", this.escHandler, true);
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    if (this.previewDebounce) clearTimeout(this.previewDebounce);
    this.previewDebounce = 0;
    this.panel.hide();
    this.unsubBuild?.();
    this.unsubBuild = null;
    this.editId = null;
    this.awaitingRollback = false;
    this.pendingCommit = false;
    this.pendingMode = null;
    this.pendingFaceIds = [];
    this.pendingBodyId = null;
    this.savedFaceSelectors = [];
    this.savedBodyId = null;
    this.lastFaceIds = [];
    this.lastBodyIds = [];
    this.rebuildLanded = false;
    this.faceSelectors.clear();
    // consumed members would dangle in the next tool's selection (same reason
    // Combine clears it after consuming the tool bodies) — clear both kinds.
    this.viewport.clearSelection();
    this.viewport.setSelectedBodies([]);
    this.active = false;
    setPrompt(null);
  }
}
