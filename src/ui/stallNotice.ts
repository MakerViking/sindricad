// The question a rebuild asks when one step goes past the sidecar's stall
// limit: wait for it, or stop it.
//
// Field report 6ddd01dc: a Mirror that fuses a body carrying 14 Text features
// with its mirror image is ONE boolean, 36 s on a Ryzen 7900X and over 60 s on
// the reporter's 2012 CPU. The sidecar restarted the engine at 60 s on every
// retry, so the model never built again and the status bar said only "⚠ : the
// geometry engine stopped responding". From the sidecar's side a slow step and
// a stuck one look the same (one native call holds the interpreter either way),
// so the person who can see the model decides. Past the limit the sidecar keeps
// waiting while the app is connected and reports how long; this shows that as a
// toast with Stop, which is the Cancel the timeline already offers.
//
// An import asks the same question (Thomas, 2026-11-21). Until then a quiet
// import was stopped at its budget, which on a slow laptop can be a read that
// was working fine. Its answer has a second button: Wait buys the extension
// the sidecar offered (the frame says how long), and the question comes back
// only if the import is still quiet when that runs out.

import type { BusyState, DocumentStore, RebuildState } from "../document/store";
import { featureNameOf, type SketchedFeature } from "../geometry/featureErrorText";
import { t } from "../i18n";
import type { ToastOptions } from "./toast";
import type { ImportStall } from "../geometry/client";

/** The toast text for a step that has been quiet for `seconds`. */
export function stallNoticeText(
  stalled: NonNullable<RebuildState["stalled"]>,
  features: readonly SketchedFeature[],
): string {
  const minutes = Math.max(1, Math.floor(stalled.seconds / 60));
  const feature = featureNameOf(features, stalled.featureId ?? undefined);
  return feature
    ? t("engine.stalledAsk", { feature, count: minutes })
    : t("engine.stalledAskUnnamed", { count: minutes });
}

/** Shows the question once per stalled step and takes it down the moment the
 *  build moves on, finishes or is stopped: a toast still asking about a step
 *  that is done would be a lie on screen. */
export class StallNotice {
  private dismiss: (() => void) | null = null;
  private shownFor: string | null = null;

  constructor(
    private show: (message: string, opts: ToastOptions) => () => void,
    private stop: () => void,
  ) {}

  update(s: Pick<RebuildState, "building" | "stalled">, features: readonly SketchedFeature[]): void {
    const st = s.building ? s.stalled : null;
    if (!st) {
      this.clear();
      return;
    }
    // One toast per stalled step: the frame repeats every second, and a
    // second step stalling later in the same build deserves its own question.
    const key = st.featureId ?? "?";
    if (this.dismiss && this.shownFor === key) return;
    this.clear();
    this.shownFor = key;
    this.dismiss = this.show(stallNoticeText(st, features), {
      kind: "warning",
      timeout: 0,
      action: { label: t("common.stop"), onClick: () => this.stop() },
    });
  }

  private clear(): void {
    this.dismiss?.();
    this.dismiss = null;
    this.shownFor = null;
  }
}

/** The toast text for an import that has been quiet for `seconds`. */
export function importStallNoticeText(stalled: ImportStall): string {
  const count = Math.max(1, Math.floor(stalled.seconds / 60));
  return stalled.name
    ? t("engine.importStalledAsk", { name: stalled.name, count })
    : t("engine.importStalledAskUnnamed", { count });
}

/** The Wait button's label: the extension the sidecar offered, in minutes. */
export function importStallWaitLabel(stalled: ImportStall): string {
  return t("engine.importStalledWait", { count: Math.max(1, Math.round(stalled.wait / 60)) });
}

/** "Wait, or Stop?" for a stalled import, driven by the busy state. One
 *  question per quiet spell: the frame repeats every second, closing the toast
 *  is "keep waiting" (as for a build), and the question comes down the moment
 *  a frame arrives without the stall (the import moved on, or Wait was taken)
 *  or the import ends. Both answers name the import that asked (`target`),
 *  not the busy op: a rebuild or a second import may be the busy one by now. */
export class ImportStallNotice {
  private dismiss: (() => void) | null = null;
  private shownFor: string | null = null;

  constructor(
    private show: (message: string, opts: ToastOptions) => () => void,
    private wait: (stalled: ImportStall) => void,
    private stop: (stalled: ImportStall) => void,
  ) {}

  update(s: Pick<BusyState, "stalled">): void {
    const st = s.stalled ?? null;
    if (this.dismiss && (!st || st.target !== this.shownFor)) this.close();
    if (!st || this.dismiss) return;
    // An answer closes the question and forgets it, so the next stalled
    // frame asks again rather than finding a handle to a toast that is gone
    // (the store may not clear the stall, e.g. a Stop the sidecar refused).
    const answer = (fn: (x: ImportStall) => void) => () => {
      this.close();
      fn(st);
    };
    const stop = { label: t("common.stop"), onClick: answer(this.stop) };
    this.shownFor = st.target;
    this.dismiss = this.show(importStallNoticeText(st), {
      kind: "warning",
      timeout: 0,
      // No extension on offer (a sidecar that sent none): Stop is the only
      // answer, and closing the toast keeps waiting, as for a build.
      ...(st.wait > 0
        ? { action: { label: importStallWaitLabel(st), onClick: answer(this.wait) }, secondaryAction: stop }
        : { action: stop }),
    });
  }

  private close(): void {
    this.dismiss?.();
    this.dismiss = null;
    this.shownFor = null;
  }
}

/** The import stall question as the app wires it (main.ts calls this, and so
 *  does the File > Import test, so the test covers the shipped wiring): Wait
 *  and Stop go to the store for the import that asked. */
export function wireImportStallNotice(
  store: Pick<DocumentStore, "onBusy" | "waitImport" | "stopImport">,
  show: (message: string, opts: ToastOptions) => () => void,
): ImportStallNotice {
  const notice = new ImportStallNotice(
    show,
    (st) => void store.waitImport(st.target),
    (st) => void store.stopImport(st.target),
  );
  store.onBusy((b) => notice.update(b));
  return notice;
}
