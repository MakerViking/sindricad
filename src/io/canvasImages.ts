// Where a canvas's image bytes live, and how they get there.
//
// The document never holds the image: a canvas carries the sha256 of its bytes
// (types.ts CanvasRef.image), and the bytes sit in a content-addressed store
// beside the document, the way an import's geometry does (container.rs). That
// keeps them out of everything the document rides in: the rebuild payload sent
// to the sidecar on every change, the undo stack (full document clones), and
// the autosave snapshot written every few seconds.
//
// Two stores, one per runtime:
//
//  - The app (Tauri): Rust owns it, `<app data>/canvas/<sha256>.<ext>`.
//    `canvas_image_pick` shows the native dialog itself, then checks the file
//    it returned and copies it in (the webview never names a path); `canvas_image_read` hands the bytes back as an
//    ArrayBuffer. A save carries them into the .sindri (`canvas/` section) and
//    an open puts them back, so the file is whole on any machine. Crash
//    recovery needs nothing extra: the snapshot names the hash, the bytes are
//    already in the store.
//
//  - A plain dev browser (no Tauri, `npm run dev`): IndexedDB, keyed the same
//    way. It survives a reload in the same browser profile, which is what makes
//    the browser's document-only download (files.ts) reopen with its canvases
//    there. It is NOT portable: a downloaded file opened in another browser
//    shows each canvas as "image missing", as its geometry would be missing.

import type { CanvasImageExt } from "../types";
import { t } from "../i18n";

/** The largest image a canvas takes. A reference photo or scan is a few MB;
 *  this leaves room for a big one while keeping a .sindri, and the memory a
 *  decode costs, bounded. Matches container.rs MAX_CANVAS_IMAGE_BYTES. */
export const MAX_CANVAS_IMAGE_BYTES = 25 * 1024 * 1024;
export const MAX_CANVAS_IMAGE_MB = MAX_CANVAS_IMAGE_BYTES / (1024 * 1024);

/** The longest side an image is drawn at. Larger images are scaled down for
 *  display only (the stored bytes are untouched): every GPU takes 4096, and a
 *  full-size 12,000 px scan would cost over 500 MB of texture memory. */
export const MAX_CANVAS_TEXTURE_SIDE = 4096;

/** Why an image could not be added or shown. Stable codes, translated by code
 *  (canvas.error.<code>), the same codes container.rs returns. */
export type CanvasImageErrorCode =
  | "too_large" | "not_image" | "unreadable" | "store_failed" | "missing" | "bad_ref" | "decode_failed"
  | "damaged" | "busy";

export class CanvasImageError extends Error {
  constructor(readonly code: CanvasImageErrorCode) {
    super(code);
  }
}

const CODES: ReadonlySet<string> = new Set(["too_large", "not_image", "unreadable", "store_failed", "missing", "bad_ref", "decode_failed", "damaged", "busy"]);

/** The user-facing sentence for an error code (or anything thrown). */
export function canvasImageMessage(e: unknown): string {
  const code = e instanceof CanvasImageError ? e.code : typeof e === "string" && CODES.has(e) ? e : "unreadable";
  return t(`canvas.error.${code}`, { limit: MAX_CANVAS_IMAGE_MB });
}

/** canvasImageMessage as a sentence of its own, for a toast: the codes'
 *  phrases are written to follow "has no image to show:", so they start in
 *  lower case and carry no full stop. */
export function canvasImageSentence(e: unknown): string {
  const m = canvasImageMessage(e);
  return `${m.charAt(0).toLocaleUpperCase()}${m.slice(1)}.`;
}

/** What a file's bytes ARE, by magic number, never by its name: PNG, JPEG or
 *  WebP, else null. Same table as container.rs sniff_image. */
export function sniffImage(head: Uint8Array): CanvasImageExt | null {
  const at = (i: number, bytes: number[]) => bytes.every((b, k) => head[i + k] === b);
  if (head.length >= 8 && at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (head.length >= 3 && at(0, [0xff, 0xd8, 0xff])) return "jpg";
  if (head.length >= 12 && at(0, [0x52, 0x49, 0x46, 0x46]) && at(8, [0x57, 0x45, 0x42, 0x50])) return "webp";
  return null;
}

export const MIME: Record<CanvasImageExt, string> = { png: "image/png", jpg: "image/jpeg", webp: "image/webp" };

/** An image now in the store. */
export interface StoredImage {
  hash: string;
  ext: CanvasImageExt;
  bytes: number;
  /** a name to call the canvas by: the file's name without its suffix */
  name: string;
}

export interface CanvasImageStore {
  /** Ask the user for an image and put it in the store. Null when they backed
   *  out; throws CanvasImageError when the file is refused. */
  pick(): Promise<StoredImage | null>;
  /** The stored bytes. Throws CanvasImageError("missing") when this store has
   *  never seen them. */
  read(hash: string, ext: CanvasImageExt): Promise<Uint8Array>;
  /** End a pick that is still waiting, as if the user had backed out, where
   *  the store can (the browser's file input; a native dialog is the user's to
   *  close). */
  cancelPick?(): void;
}

const isTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
const baseName = (p: string) => (p.split(/[\\/]/).pop() ?? p).replace(/\.[^.]+$/, "");

function asCode(e: unknown): CanvasImageErrorCode {
  const s = e instanceof Error ? e.message : String(e);
  return CODES.has(s) ? (s as CanvasImageErrorCode) : "unreadable";
}

/** The app's store: Rust opens the dialog, reads, checks and keeps the bytes.
 *  The webview never hands Rust a path (container.rs canvas_image_pick). */
class TauriCanvasImages implements CanvasImageStore {
  async pick(): Promise<StoredImage | null> {
    const { invoke } = await import("@tauri-apps/api/core");
    let r: { busy?: boolean; cancelled: boolean; image: { hash: string; ext: CanvasImageExt; bytes: number } | null; name: string | null };
    try {
      r = await invoke("canvas_image_pick", { filterName: t("canvas.filter") });
    } catch (e) {
      throw new CanvasImageError(asCode(e));
    }
    // another canvas dialog is open (Rust allows one): none was opened for this
    if (r.busy) throw new CanvasImageError("busy");
    if (r.cancelled || !r.image) return null;
    return { ...r.image, name: r.name ?? "" };
  }
  async read(hash: string, ext: CanvasImageExt): Promise<Uint8Array> {
    const { invoke } = await import("@tauri-apps/api/core");
    try {
      const buf = await invoke<ArrayBuffer>("canvas_image_read", { hash, ext });
      return new Uint8Array(buf);
    } catch (e) {
      throw new CanvasImageError(asCode(e));
    }
  }
}

const DB_NAME = "sindri-canvas-images";
const DB_STORE = "images";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(DB_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idb<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(DB_STORE, mode);
      const req = fn(tx.objectStore(DB_STORE));
      tx.oncomplete = () => resolve(req.result as T);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Check bytes the way Rust does before they are kept: the size cap, then what
 *  the bytes are. Returns the format they really are. */
export function checkImageBytes(bytes: Uint8Array): CanvasImageExt {
  if (bytes.byteLength > MAX_CANVAS_IMAGE_BYTES) throw new CanvasImageError("too_large");
  const ext = sniffImage(bytes.subarray(0, 16));
  if (!ext) throw new CanvasImageError("not_image");
  return ext;
}

/** The id of the browser build's image input. One hidden <input type="file">
 *  that lives in the page, so a script driving the UI (an e2e, a tutorial
 *  recording) can find it and set a file on it (CDP DOM.setFileInputFiles,
 *  playwright setInputFiles). It carries data-armed="true" while a pick is
 *  waiting for a file; a file set on it at any other time is ignored. */
export const CANVAS_IMAGE_INPUT_ID = "canvas-image-input";

/** How soon after the click a file dialog's `cancel` is taken to be no
 *  dialog at all (see the input's cancel handler). */
const CANCEL_GRACE_MS = 400;

/** The dev browser's store: a file input, then memory and IndexedDB.
 *
 *  Memory is what this session reads from, so insert, calibrate, draw and save
 *  work whether or not IndexedDB does (a private window, a locked-down headless
 *  profile). IndexedDB is the copy that survives a reload of the page, best
 *  effort: when it fails, the image is still there until the tab closes. */
class BrowserCanvasImages implements CanvasImageStore {
  private memory = new Map<string, Uint8Array>();
  private clickedAt = 0;
  private pending: { resolve: (s: StoredImage | null) => void; reject: (e: unknown) => void } | null = null;

  private input(): HTMLInputElement {
    let input = document.getElementById(CANVAS_IMAGE_INPUT_ID) as HTMLInputElement | null;
    if (input) return input;
    input = document.createElement("input");
    input.type = "file";
    input.id = CANVAS_IMAGE_INPUT_ID;
    // i18n-ignore a MIME/extension filter for the file input, not UI text
    input.accept = "image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp";
    input.hidden = true;
    input.dataset.armed = "false";
    input.addEventListener("change", () => this.onChange(input!));
    // A browser that shows no dialog at all (headless Chromium) fires `cancel`
    // the moment the input is clicked. That is not a person backing out, and
    // honouring it would disarm the input before a script driving the UI can
    // set its file, so a cancel within CANCEL_GRACE_MS of the click is ignored:
    // the input stays armed. A person closing a real dialog takes far longer.
    input.addEventListener("cancel", () => {
      if (performance.now() - this.clickedAt >= CANCEL_GRACE_MS) this.settle(null);
    });
    document.body.appendChild(input);
    return input;
  }

  private settle(result: StoredImage | null, error?: unknown) {
    const p = this.pending;
    this.pending = null;
    const input = document.getElementById(CANVAS_IMAGE_INPUT_ID) as HTMLInputElement | null;
    if (input) input.dataset.armed = "false";
    if (!p) return;
    if (error !== undefined) p.reject(error);
    else p.resolve(result);
  }

  private onChange(input: HTMLInputElement) {
    const file = input.files?.[0];
    input.value = ""; // the same file chosen twice still fires change
    if (!this.pending) return; // not asked for: nothing waits for it
    if (!file) return this.settle(null);
    // the size is known before a byte is read: refuse there
    if (file.size > MAX_CANVAS_IMAGE_BYTES) return this.settle(null, new CanvasImageError("too_large"));
    void this.keep(file).then((s) => this.settle(s), (e) => this.settle(null, e));
  }

  cancelPick() {
    this.settle(null);
  }

  pick(): Promise<StoredImage | null> {
    this.settle(null); // a pick nobody finished gives way to this one
    const input = this.input();
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      input.dataset.armed = "true";
      this.clickedAt = performance.now();
      input.click();
    });
  }

  async keep(file: File): Promise<StoredImage> {
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
    } catch {
      throw new CanvasImageError("unreadable");
    }
    const ext = checkImageBytes(bytes);
    const hash = await sha256Hex(bytes);
    this.memory.set(`${hash}.${ext}`, bytes);
    try {
      await idb("readwrite", (s) => s.put(bytes, `${hash}.${ext}`));
    } catch {
      console.warn("canvas image: IndexedDB unavailable, kept for this session only");
    }
    return { hash, ext, bytes: bytes.byteLength, name: baseName(file.name) };
  }

  async read(hash: string, ext: CanvasImageExt): Promise<Uint8Array> {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new CanvasImageError("bad_ref");
    let bytes = this.memory.get(`${hash}.${ext}`);
    if (!bytes) {
      let got: unknown;
      try {
        got = await idb("readonly", (s) => s.get(`${hash}.${ext}`));
      } catch {
        got = undefined; // no IndexedDB: only what this session was given
      }
      if (!(got instanceof Uint8Array) && !(got instanceof ArrayBuffer)) throw new CanvasImageError("missing");
      bytes = got instanceof Uint8Array ? got : new Uint8Array(got);
      this.memory.set(`${hash}.${ext}`, bytes);
    }
    if (checkImageBytes(bytes) !== ext) throw new CanvasImageError("not_image");
    return bytes;
  }
}

let store: CanvasImageStore | null = null;
/** The store for this runtime. Tests replace it with setCanvasImageStore. */
export function canvasImageStore(): CanvasImageStore {
  return (store ??= isTauri() ? new TauriCanvasImages() : new BrowserCanvasImages());
}
export function setCanvasImageStore(s: CanvasImageStore | null) {
  store = s;
}

/** A decoded image ready to be a texture, and its size in pixels as stored
 *  (before any display scale-down). */
export interface DecodedImage {
  source: HTMLImageElement | HTMLCanvasElement;
  width: number;
  height: number;
}

/** Decode stored bytes. Untrusted input: the format is re-checked from the
 *  bytes, and a decode failure is a CanvasImageError("decode_failed"), never a
 *  throw out of the renderer. An HTMLImageElement rather than createImageBitmap
 *  because WebKitGTK's support for the latter's resize options is uneven, and
 *  the image element decodes everywhere the webview runs. */
export async function decodeCanvasImage(bytes: Uint8Array, maxSide = MAX_CANVAS_TEXTURE_SIDE): Promise<DecodedImage> {
  const ext = checkImageBytes(bytes);
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: MIME[ext] }));
  try {
    const img = new Image();
    img.decoding = "async";
    img.src = url;
    try {
      await img.decode();
    } catch {
      throw new CanvasImageError("decode_failed");
    }
    const width = img.naturalWidth, height = img.naturalHeight;
    if (!(width > 0 && height > 0)) throw new CanvasImageError("decode_failed");
    const scale = Math.min(1, maxSide / Math.max(width, height));
    if (scale >= 1) return { source: img, width, height };
    const cv = document.createElement("canvas");
    cv.width = Math.max(1, Math.round(width * scale));
    cv.height = Math.max(1, Math.round(height * scale));
    const g = cv.getContext("2d");
    if (!g) throw new CanvasImageError("decode_failed");
    g.imageSmoothingQuality = "high";
    g.drawImage(img, 0, 0, cv.width, cv.height);
    return { source: cv, width, height };
  } finally {
    // the decoded pixels outlive the URL: decode() has finished with it
    URL.revokeObjectURL(url);
  }
}

/** Decoded images by `<hash>.<ext>`, so a canvas edit (which redraws every
 *  canvas) never decodes again, and two canvases of one image share it. A
 *  failure is remembered too, so a broken image is reported once, not on
 *  every redraw. */
const decoded = new Map<string, Promise<DecodedImage>>();
/** Keys whose load has FAILED, recorded the moment it fails, so forgetting the
 *  failures is synchronous. It used to delete them in a .catch() callback, a
 *  microtask that ran only AFTER store.load()'s own redraw had read the stale
 *  rejected promise again, so an image that an Open had just put in the store
 *  stayed "missing" until the next document change. */
const failedKeys = new Set<string>();
export function loadCanvasImage(hash: string, ext: CanvasImageExt): Promise<DecodedImage> {
  const key = `${hash}.${ext}`;
  let p = decoded.get(key);
  if (!p) {
    const mine = canvasImageStore().read(hash, ext).then((b) => decodeCanvasImage(b));
    p = mine;
    decoded.set(key, mine);
    failedKeys.delete(key);
    mine.catch(() => {
      if (decoded.get(key) === mine) failedKeys.add(key);
    });
  }
  return p;
}
/** Forget a cached decode (a missing image that may since have arrived, after
 *  an Open put it in the store). */
export function forgetCanvasImage(hash: string, ext: CanvasImageExt) {
  decoded.delete(`${hash}.${ext}`);
  failedKeys.delete(`${hash}.${ext}`);
}
/** Forget every failed load, at once; the successful ones stay. A load that is
 *  still in flight is forgotten too: it may be about to fail for the same
 *  reason, and a fresh read now finds what the Open just brought in. */
export function forgetFailedCanvasImages(inFlight: ReadonlySet<string> = new Set()) {
  for (const k of failedKeys) decoded.delete(k);
  for (const k of inFlight) decoded.delete(k);
  failedKeys.clear();
}
