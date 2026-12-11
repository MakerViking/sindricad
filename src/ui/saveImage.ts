// File > Save Image: a small docked panel (background, size, edges), then the
// native save dialog, then a PNG on disk. The picture itself is
// viewport/presentationShot.ts. The panel stays docked, not modal, so the
// camera can still be framed while it is open; the shot is taken of the view as
// it is when OK is pressed.

import { ToolPanel } from "./toolPanel";
import { toast } from "./toast";
import { t } from "../i18n";
import { isImeComposing } from "./focus";
import {
  DEFAULT_SHOT,
  SHOT_BACKGROUNDS,
  SHOT_SIZES,
  shotFileName,
  shotPixelSize,
  type ShotImage,
  type ShotOptions,
} from "../viewport/presentationShot";

const KEY = "sindricad.saveImage";

/** The last options used, so a second image comes out like the first. */
export function loadShotOptions(): ShotOptions {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<ShotOptions> | null;
    if (!raw || typeof raw !== "object") return { ...DEFAULT_SHOT };
    return {
      background: SHOT_BACKGROUNDS.includes(raw.background!) ? raw.background! : DEFAULT_SHOT.background,
      size: SHOT_SIZES.includes(raw.size!) ? raw.size! : DEFAULT_SHOT.size,
      edges: typeof raw.edges === "boolean" ? raw.edges : DEFAULT_SHOT.edges,
    };
  } catch {
    return { ...DEFAULT_SHOT };
  }
}

export function saveShotOptions(o: ShotOptions) {
  try {
    localStorage.setItem(KEY, JSON.stringify(o));
  } catch {
    /* ignore */
  }
}

/** RGBA pixels to PNG bytes, through a 2D canvas. */
export async function encodePng(img: ShotImage): Promise<Uint8Array> {
  const c = document.createElement("canvas");
  c.width = img.width;
  c.height = img.height;
  const ctx = c.getContext("2d")!;
  const id = ctx.createImageData(img.width, img.height);
  id.data.set(img.data);
  ctx.putImageData(id, 0, 0);
  const blob = await new Promise<Blob | null>((res) => c.toBlob(res, "image/png"));
  if (!blob) throw new Error("PNG encoding failed");
  return new Uint8Array(await blob.arrayBuffer());
}

export interface SaveImageDeps {
  render(opts: ShotOptions): ShotImage;
  /** the canvas's CSS size, for the size labels */
  viewSize(): { width: number; height: number };
  docName(): string;
  /** why a shot cannot be taken right now (an open sketch dims the bodies), or null */
  blocked(): string | null;
  write(bytes: Uint8Array, name: string): Promise<string | null>;
  /** PNG encoder; encodePng unless a test stands in for the canvas */
  encode?: (img: ShotImage) => Promise<Uint8Array>;
}

export class SaveImagePanel {
  private panel = new ToolPanel("save-image-panel", "save-image");
  private opts: ShotOptions = loadShotOptions();
  private open = false;
  private busy = false;
  private boundKey = (e: KeyboardEvent) => this.onKey(e);

  constructor(private deps: SaveImageDeps) {}

  get isOpen(): boolean {
    return this.open;
  }

  show() {
    this.opts = loadShotOptions();
    const v = this.deps.viewSize();
    const dpr = window.devicePixelRatio || 1;
    const px = (size: ShotOptions["size"]) => {
      const p = shotPixelSize(size, v, dpr);
      return { w: p.width, h: p.height };
    };
    this.panel.show(t("saveImage.title"), [
      {
        kind: "choice", id: "background", label: t("saveImage.background"),
        options: [
          { value: "viewport", label: t("saveImage.bg.viewport"), title: t("saveImage.bg.viewportTitle") },
          { value: "white", label: t("saveImage.bg.white") },
          { value: "transparent", label: t("saveImage.bg.transparent"), title: t("saveImage.bg.transparentTitle") },
        ],
      },
      {
        kind: "select", id: "size", label: t("saveImage.size"),
        options: [
          { value: "window", label: t("saveImage.sizeWindow", px("window")) },
          { value: "window2x", label: t("saveImage.sizeWindow2x", px("window2x")) },
          { value: "fhd", label: t("saveImage.sizeFhd") },
          { value: "uhd", label: t("saveImage.sizeUhd") },
        ],
      },
      {
        kind: "toggles", id: "edges", label: t("saveImage.show"),
        options: [{ value: "edges", label: t("saveImage.edges") }],
      },
    ], {
      onChoice: (id, value) => {
        if (id === "background") this.opts.background = value as ShotOptions["background"];
        this.sync();
      },
      onSelect: (id, value) => {
        if (id === "size") this.opts.size = value as ShotOptions["size"];
        this.sync();
      },
      onToggle: (id) => {
        if (id === "edges") this.opts.edges = !this.opts.edges;
        this.sync();
      },
      onOk: () => void this.commit(),
      onCancel: () => this.close(),
    });
    this.sync();
    if (!this.open) window.addEventListener("keydown", this.boundKey, true);
    this.open = true;
  }

  close() {
    if (!this.open) return;
    this.open = false;
    window.removeEventListener("keydown", this.boundKey, true);
    this.panel.hide();
  }

  private sync() {
    this.panel.setChoice("background", this.opts.background);
    this.panel.setSelect("size", this.opts.size);
    this.panel.setToggles("edges", this.opts.edges ? ["edges"] : []);
    this.panel.setWarning(null);
  }

  /** OK: take the shot of the view as it is now, then ask where to put it. */
  async commit(): Promise<string | null> {
    if (this.busy) return null;
    const why = this.deps.blocked();
    if (why) {
      this.panel.setWarning(why);
      return null;
    }
    this.busy = true;
    try {
      const opts = { ...this.opts };
      saveShotOptions(opts);
      const img = this.deps.render(opts);
      this.close();
      const bytes = await (this.deps.encode ?? encodePng)(img);
      const path = await this.deps.write(bytes, shotFileName(this.deps.docName()));
      if (path) toast(t("saveImage.saved", { path, w: img.width, h: img.height }), { kind: "info" });
      return path;
    } catch (e) {
      console.error("[save image]", e);
      toast(t("saveImage.failed", { reason: e instanceof Error ? e.message : String(e) }), { kind: "error" });
      return null;
    } finally {
      this.busy = false;
    }
  }

  private onKey(e: KeyboardEvent) {
    if (!this.open || isImeComposing(e)) return;
    const inPanel = this.panel.owns(e.target);
    const inField = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
    if (e.key === "Escape" && (inPanel || !inField)) {
      e.preventDefault();
      e.stopPropagation();
      this.close();
      return;
    }
    if (e.key === "Enter" && (inPanel || !inField)) {
      if (e.target === this.panel.cancelButton) return;
      e.preventDefault();
      e.stopPropagation();
      void this.commit();
    }
  }
}
