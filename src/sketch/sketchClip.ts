// The sketch clipboard on the SYSTEM clipboard: what Ctrl+C in a sketch, and
// right-click a sketch > Copy sketch, put there as text, so another
// SindriCAD window, or this one after a restart, can paste it (Doug: "copy a
// sketch, close the part, open a new instance, paste the sketch").
//
// The text is a versioned envelope that says what it is:
//   {"sindricad":"sketch-clip","v":1,"units":"mm","nonce":"…","entities":[…],"constraints":[…]}
// Entities are resolved (plain numbers, sketch mm), constraints are the ones
// among them. No parameter bindings travel: a parameter belongs to its
// document, and the same name in another part means something else. No
// projected geometry travels either: it is linked to a model the other part
// does not have, so a whole-sketch copy carries it as the plain curves Copy
// sketch to plane makes of it, and an in-sketch Copy leaves it behind as Copy
// does.
//
// What comes back from the clipboard is UNTRUSTED text: anything could have
// put it there. decodeSketchClip rebuilds every entity and constraint field by
// field from a closed list of types, with finite numbers in range and ids of a
// fixed shape, and refuses the whole payload on the first thing that does not
// fit. Nothing from the text is spread into an object the app keeps.
//
// How the text gets there and back, measured 2026-12-11 (WebKitGTK 2.54 in an
// isolated KWin, two processes; headless Chromium 158 for WebView2's engine):
// navigator.clipboard.writeText inside the Ctrl+C keydown works on both with
// no permission; a Ctrl+V keydown that is NOT default-prevented makes the
// engine fire a `paste` event, with the text in clipboardData, even with the
// canvas or the page body focused, before any setTimeout(0) the keydown armed.
// navigator.clipboard.readText is avoided: WebView2 answers it with a
// permission prompt unless the host grants it.

import type { CadDocument, Feature, PlaceOffset, SketchConstraint } from "../types";
import type { ResolvedEntity } from "./snap";
import { copiedConstraints } from "./id";
import { breakLink } from "./modify";
import { resolveEntities } from "./resolve";
import { isOriginGeometry } from "./origin";
import { entityPolyline } from "./region";
import { isEditableTarget } from "../ui/focus";

export const CLIP_KIND = "sketch-clip";
export const CLIP_VERSION = 1;

/** Caps on what a paste will take. A real sketch is far below every one. */
export const CLIP_LIMITS = {
  textChars: 16_000_000,
  entities: 20_000,
  constraints: 100_000,
  splinePoints: 20_000,
  textLength: 5_000,
  fontLength: 256,
  coord: 1e7, // mm: ten kilometres
  sides: 1_024,
  pointIndex: 4_096,
} as const;

/** What a copy holds: the entities and the constraints among them. */
export interface ClipContent {
  entities: ResolvedEntity[];
  constraints: SketchConstraint[];
}
export interface ClipPayload extends ClipContent {
  nonce: string;
}

export type ClipRead =
  | { kind: "none" } // not a SindriCAD sketch: someone else's text, or nothing
  | { kind: "bad"; why: "malformed" | "newer" }
  | { kind: "ok"; clip: ClipPayload };

// --- whose copy, and from which document -----------------------------------

/** This page's own prefix on every nonce it issues: a payload with it was
 *  copied in this window, so the window's own clipboard (which carries the
 *  parameter bindings) is the one to paste. */
const SESSION = randomToken();
let issued = 0;
export function newClipNonce(): string {
  return `${SESSION}-${issued++}`;
}
export function isOwnNonce(nonce: string): boolean {
  return nonce.startsWith(`${SESSION}-`);
}

function randomToken(): string {
  const bytes = new Uint8Array(9);
  globalThis.crypto?.getRandomValues?.(bytes);
  if (bytes.every((b) => b === 0)) for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(36).padStart(2, "0")).join("");
}

/** Which document is open: bumped each time the store replaces it (New, Open,
 *  Close, Recover). A copy remembers it, and a paste into another document
 *  leaves the copy's parameter bindings behind. */
let docEpoch = 0;
export function noteDocumentReplaced(): void {
  docEpoch++;
}
export function currentDocEpoch(): number {
  return docEpoch;
}

// --- encode -----------------------------------------------------------------

/** The middle of the copied geometry's bounding box: what a paste puts under
 *  the pointer. */
export function clipAnchor(entities: readonly ResolvedEntity[]): { x: number; y: number } {
  // a loop, not Math.min(...xs): a pasted payload may hold more points than
  // a call takes arguments
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const e of entities) {
    for (const p of e.type === "text" ? [{ x: e.x, y: e.y }] : entityPolyline(e)) {
      if (p.x < x0) x0 = p.x;
      if (p.x > x1) x1 = p.x;
      if (p.y < y0) y0 = p.y;
      if (p.y > y1) y1 = p.y;
    }
  }
  return x0 <= x1 && y0 <= y1 ? { x: (x0 + x1) / 2, y: (y0 + y1) / 2 } : { x: 0, y: 0 };
}

export function encodeSketchClip(content: ClipContent, nonce: string): string {
  return JSON.stringify({
    sindricad: CLIP_KIND,
    v: CLIP_VERSION,
    units: "mm",
    nonce,
    entities: content.entities.filter((e) => e.type !== "projected"),
    constraints: content.constraints,
  });
}

// --- decode (untrusted) -----------------------------------------------------

class Malformed extends Error {}
const bad = (): never => {
  throw new Malformed();
};

const ENTITY_ID = /^[A-Za-z0-9_#.:-]{1,64}$/;
const OPERAND_ID = /^[A-Za-z0-9_#.:-]{1,64}(~\d{1,4})?$/;
const NONCE = /^[A-Za-z0-9_-]{1,64}$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function num(o: Record<string, unknown>, k: string, opt: { positive?: boolean } = {}): number {
  const v = o[k];
  if (typeof v !== "number" || !Number.isFinite(v) || Math.abs(v) > CLIP_LIMITS.coord) return bad();
  if (opt.positive && !(v > 0)) return bad();
  return v;
}
function optNum(o: Record<string, unknown>, k: string, opt: { positive?: boolean } = {}): number | undefined {
  return o[k] === undefined ? undefined : num(o, k, opt);
}
function int(o: Record<string, unknown>, k: string, lo: number, hi: number): number {
  const v = o[k];
  if (typeof v !== "number" || !Number.isInteger(v) || v < lo || v > hi) return bad();
  return v;
}
function str(o: Record<string, unknown>, k: string, re: RegExp): string {
  const v = o[k];
  if (typeof v !== "string" || !re.test(v)) return bad();
  return v;
}
function flag(o: Record<string, unknown>, k: string): boolean | undefined {
  const v = o[k];
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") return bad();
  return v;
}
/** a `?: true` field: present and true, or absent (false is dropped) */
function trueFlag(o: Record<string, unknown>, k: string): true | undefined {
  return flag(o, k) ? true : undefined;
}
function oneOf<T extends string>(o: Record<string, unknown>, k: string, allowed: readonly T[]): T | undefined {
  const v = o[k];
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !(allowed as readonly string[]).includes(v)) return bad();
  return v as T;
}
function placeOffset(v: unknown): PlaceOffset {
  if (!isObj(v)) return bad();
  return { ox: num(v, "ox"), oy: num(v, "oy") };
}

const DIM_FIELDS = ["width", "height", "diameter", "length", "radius", "angle", "x", "y"] as const;
function dimPlace(o: Record<string, unknown>): { dimPlace?: Partial<Record<(typeof DIM_FIELDS)[number], PlaceOffset>> } {
  const v = o.dimPlace;
  if (v === undefined) return {};
  if (!isObj(v)) return bad();
  const out: Partial<Record<(typeof DIM_FIELDS)[number], PlaceOffset>> = {};
  for (const [k, p] of Object.entries(v)) {
    if (!(DIM_FIELDS as readonly string[]).includes(k)) return bad();
    out[k as (typeof DIM_FIELDS)[number]] = placeOffset(p);
  }
  return Object.keys(out).length ? { dimPlace: out } : {};
}

/** Only fields that are set: an absent optional stays absent (byte
 *  stability, as everywhere in the document). */
function defined(o: Record<string, unknown>): Record<string, unknown> {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}

function entity(raw: unknown): ResolvedEntity {
  if (!isObj(raw)) return bad();
  const id = str(raw, "id", ENTITY_ID);
  const construction = flag(raw, "construction") ? { construction: true } : {};
  switch (raw.type) {
    case "line":
      return { type: "line", id, x1: num(raw, "x1"), y1: num(raw, "y1"), x2: num(raw, "x2"), y2: num(raw, "y2"), ...construction, ...dimPlace(raw) };
    case "rectangle":
      return { type: "rectangle", id, width: num(raw, "width"), height: num(raw, "height"), x: num(raw, "x"), y: num(raw, "y"), ...construction, ...dimPlace(raw) };
    case "circle":
      return { type: "circle", id, radius: num(raw, "radius", { positive: true }), x: num(raw, "x"), y: num(raw, "y"), ...construction, ...dimPlace(raw) };
    case "arc":
      return { type: "arc", id, x1: num(raw, "x1"), y1: num(raw, "y1"), x2: num(raw, "x2"), y2: num(raw, "y2"), mx: num(raw, "mx"), my: num(raw, "my"), ...construction };
    case "spline": {
      const pts = raw.points;
      if (!Array.isArray(pts) || pts.length < 2 || pts.length > CLIP_LIMITS.splinePoints) return bad();
      const points = pts.map((p) => (isObj(p) ? { x: num(p, "x"), y: num(p, "y") } : bad()));
      // tangent handles: one per point, each null or a finite vector
      const tans = raw.tangents;
      if (tans !== undefined && (!Array.isArray(tans) || tans.length !== points.length)) return bad();
      const tangents = tans === undefined ? undefined
        : tans.map((q) => (q === null ? null : isObj(q) ? { x: num(q, "x"), y: num(q, "y") } : bad()));
      return defined({
        type: "spline", id, points, asDrawn: trueFlag(raw, "asDrawn"), closed: trueFlag(raw, "closed"),
        ...(tangents?.some((q) => q) ? { tangents } : {}), ...construction,
      }) as ResolvedEntity;
    }
    case "point":
      return { type: "point", id, x: num(raw, "x"), y: num(raw, "y"), ...construction };
    case "polygon":
      return {
        type: "polygon", id, x: num(raw, "x"), y: num(raw, "y"), radius: num(raw, "radius", { positive: true }),
        sides: int(raw, "sides", 3, CLIP_LIMITS.sides), angle: num(raw, "angle"), ...construction, ...dimPlace(raw),
      };
    case "slot":
      return {
        type: "slot", id, x1: num(raw, "x1"), y1: num(raw, "y1"), x2: num(raw, "x2"), y2: num(raw, "y2"),
        width: num(raw, "width", { positive: true }), ...construction, ...dimPlace(raw),
      };
    case "text": {
      const text = raw.text;
      if (typeof text !== "string" || text.length > CLIP_LIMITS.textLength) return bad();
      const font = raw.font;
      if (font !== undefined && (typeof font !== "string" || font.length > CLIP_LIMITS.fontLength)) return bad();
      return defined({
        type: "text", id, text, x: num(raw, "x"), y: num(raw, "y"), height: num(raw, "height", { positive: true }),
        angle: num(raw, "angle"),
        font: font as string | undefined,
        style: oneOf(raw, "style", ["regular", "bold", "italic", "bolditalic"] as const),
        align: oneOf(raw, "align", ["left", "center", "right"] as const),
        pathRef: raw.pathRef === undefined ? undefined : str(raw, "pathRef", OPERAND_ID),
        positionOnPath: optNum(raw, "positionOnPath"),
        boxWidth: optNum(raw, "boxWidth", { positive: true }),
        ...construction,
      }) as ResolvedEntity;
    }
    default:
      // "projected" included: linked geometry never travels (encodeSketchClip)
      return bad();
  }
}

// One row per constraint type: each field and what it holds. A field not
// listed is dropped; a listed field of the wrong shape refuses the payload.
type FieldKind = "op" | "pt" | "num" | "id?" | "driven?" | "place?" | "true?" | "end" | "end?" | "pairs";
const L = { line: "op" } as const;
const LL = { l1: "op", l2: "op" } as const;
const PP = { e1: "op", p1: "pt", e2: "op", p2: "pt" } as const;
const DIM = { id: "id?", value: "num", driven: "driven?", place: "place?" } as const;
const CONSTRAINT_FIELDS: Record<SketchConstraint["type"], Record<string, FieldKind>> = {
  horizontal: L,
  vertical: L,
  parallel: LL,
  perpendicular: LL,
  equal: LL,
  collinear: LL,
  distance: { id: "id?", line: "op", value: "num" },
  diameter: { id: "id?", circle: "op", value: "num" },
  p2pDistance: { ...PP, ...DIM },
  p2pDistanceX: { ...PP, ...DIM, alignment: "true?" },
  p2pDistanceY: { ...PP, ...DIM, alignment: "true?" },
  pointsHorizontal: PP,
  pointsVertical: PP,
  p2lDistance: { e: "op", p: "pt", line: "op", ...DIM },
  radialGap: { inner: "op", outer: "op", ...DIM },
  c2cDistance: { c1: "op", c2: "op", ...DIM },
  c2lDistance: { circle: "op", line: "op", ...DIM },
  p2cDistance: { e: "op", p: "pt", circle: "op", ...DIM },
  tangent: { line: "op", circle: "op" },
  coincident: { ...PP, snap: "true?" },
  concentric: { c1: "op", c2: "op" },
  midpoint: { e: "op", p: "pt", line: "op", snap: "true?" },
  pointOn: { e: "op", p: "pt", curve: "op", snap: "true?" },
  symmetric: { ...PP, line: "op" },
  angle: { ...LL, ...DIM },
  radius: { e: "op", ...DIM },
  fix: { e: "op", p: "pt" },
  equalRadius: { a: "op", b: "op" },
  tangent2: { a: "op", b: "op" },
  splineTangent: { spline: "op", end: "end", other: "op", otherEnd: "end?" },
  offset: { pairs: "pairs", ...DIM },
};

function constraint(raw: unknown): SketchConstraint {
  if (!isObj(raw) || typeof raw.type !== "string" || !Object.hasOwn(CONSTRAINT_FIELDS, raw.type)) return bad();
  const spec = CONSTRAINT_FIELDS[raw.type as SketchConstraint["type"]];
  const out: Record<string, unknown> = { type: raw.type };
  for (const [k, kind] of Object.entries(spec)) {
    const v = raw[k];
    switch (kind) {
      case "op": out[k] = str(raw, k, OPERAND_ID); break;
      case "pt": out[k] = int(raw, k, -1, CLIP_LIMITS.pointIndex); break;
      case "num": out[k] = num(raw, k); break;
      case "id?": if (v !== undefined) out[k] = str(raw, k, ENTITY_ID); break;
      case "driven?": if (v !== undefined) out[k] = flag(raw, k); break;
      case "place?": if (v !== undefined) out[k] = placeOffset(v); break;
      case "true?": if (trueFlag(raw, k)) out[k] = true; break;
      case "end": out[k] = int(raw, k, 0, 1); break;
      case "end?": if (v !== undefined) out[k] = int(raw, k, 0, 1); break;
      case "pairs": {
        if (!Array.isArray(v) || !v.length || v.length > CLIP_LIMITS.entities) return bad();
        out[k] = v.map((p) => (isObj(p) ? { src: str(p, "src", OPERAND_ID), cpy: str(p, "cpy", OPERAND_ID) } : bad()));
        break;
      }
    }
  }
  return out as SketchConstraint;
}

/** Read clipboard text. "none" for anything that is not a SindriCAD sketch
 *  (the caller falls back to the window's own clipboard), "bad" for one that
 *  says it is and is not readable, "ok" with a rebuilt, validated copy. */
export function decodeSketchClip(text: string | null | undefined): ClipRead {
  if (typeof text !== "string") return { kind: "none" };
  const s = text.trim();
  if (!s.startsWith("{") || !s.includes(CLIP_KIND)) return { kind: "none" };
  if (s.length > CLIP_LIMITS.textChars) return { kind: "bad", why: "malformed" };
  let root: unknown;
  try {
    root = JSON.parse(s);
  } catch {
    // a broken payload that still names itself is ours, truncated or damaged
    return /^\{\s*"sindricad"\s*:\s*"sketch-clip"/.test(s) ? { kind: "bad", why: "malformed" } : { kind: "none" };
  }
  if (!isObj(root) || root.sindricad !== CLIP_KIND) return { kind: "none" };
  if (typeof root.v === "number" && Number.isInteger(root.v) && root.v > CLIP_VERSION) return { kind: "bad", why: "newer" };
  try {
    if (root.v !== CLIP_VERSION) bad();
    if (root.units !== undefined && root.units !== "mm") bad();
    const nonce = str(root, "nonce", NONCE);
    const ents = root.entities, cons = root.constraints ?? [];
    if (!Array.isArray(ents) || !ents.length || ents.length > CLIP_LIMITS.entities) bad();
    if (!Array.isArray(cons) || cons.length > CLIP_LIMITS.constraints) bad();
    const entities = (ents as unknown[]).map(entity);
    const ids = new Set(entities.map((e) => e.id));
    if (ids.size !== entities.length) bad(); // two entities under one id
    // Constraints come through Copy's own rule (copiedConstraints): one that
    // names anything outside the payload is left out, never pointed at
    // whatever has that id in the sketch it lands in.
    const same = new Map([...ids].map((id) => [id, id]));
    const constraints = copiedConstraints((cons as unknown[]).map(constraint), same);
    return { kind: "ok", clip: { nonce, entities, constraints } };
  } catch (e) {
    if (e instanceof Malformed) return { kind: "bad", why: "malformed" };
    throw e;
  }
}

// --- a whole sketch ---------------------------------------------------------

type SketchFeature = Extract<Feature, { type: "sketch" }>;

/** Everything sketch `sketchId` draws, for right-click > Copy sketch: its
 *  entities as they resolve now, pattern copies included as plain geometry,
 *  projected curves as the plain curves Break Link (and Copy sketch to plane)
 *  makes of them, and the constraints among them. Null when there is no such
 *  sketch or it draws nothing. */
export function sketchClipOfFeature(doc: CadDocument, sketchId: string): ClipContent | null {
  const f = doc.features.find((x): x is SketchFeature => x.id === sketchId && x.type === "sketch");
  if (!f) return null;
  const resolved = resolveEntities(f, doc.parameters ?? {}).filter((e) => !isOriginGeometry(e.id));
  const linked = new Set(resolved.filter((e) => e.type === "projected").map((e) => e.id));
  const entities = breakLink(resolved, linked);
  if (!entities.length) return null;
  const same = new Map(entities.map((e) => [e.id, e.id]));
  return { entities: structuredClone(entities), constraints: copiedConstraints(f.constraints ?? [], same) };
}

// --- the system clipboard ---------------------------------------------------

/** Put `text` on the system clipboard. Must be called inside the user's
 *  gesture (the keydown, the menu click), before any await. Resolves false
 *  when the engine refuses or has no clipboard API; the window's own
 *  clipboard still has the copy then. */
export function writeClipText(text: string): Promise<boolean> {
  const clip = globalThis.navigator?.clipboard;
  if (!clip?.writeText) return Promise.resolve(false);
  try {
    return clip.writeText(text).then(
      () => true,
      (err: unknown) => {
        console.warn("[sketch clipboard] the system clipboard refused the copy:", err);
        return false;
      },
    );
  } catch (err) {
    console.warn("[sketch clipboard] the system clipboard refused the copy:", err);
    return Promise.resolve(false);
  }
}

interface PasteEventLike {
  target: EventTarget | null;
  clipboardData?: { getData(type: string): string } | null;
  preventDefault(): void;
}

/** Ctrl+V in a sketch, through the engine's own paste: the keymap leaves that
 *  keydown's default alone and calls `armKeyPaste`, the engine fires `paste`
 *  with the system clipboard's text (synchronously, inside the keydown's
 *  default action), and `paste(text)` runs with it. An engine that fires no
 *  paste event leaves the armed fallback to run `paste(null)` on the next
 *  tick: the window's own clipboard, as before. A paste into a text field is
 *  the field's. A paste event no keystroke armed (a middle click on Linux
 *  pastes the primary selection) is not a sketch paste and is left alone. */
export function installSketchPaste(
  target: { addEventListener(type: "paste", fn: (e: PasteEventLike) => void): void },
  sketchActive: () => boolean,
  paste: (osText: string | null) => void,
  later: (fn: () => void) => unknown = (fn) => setTimeout(fn, 0),
): { armKeyPaste(): void } {
  let armed = 0; // the keystroke the fallback belongs to; 0: none pending
  let seq = 0;
  target.addEventListener("paste", (e) => {
    // only the paste a Ctrl+V keystroke armed, and only before its fallback
    // ran: WebKitGTK also fires paste for a middle click (the primary
    // selection), and the middle button pans in a sketch
    if (!armed || !sketchActive() || isEditableTarget(e.target)) return;
    e.preventDefault();
    armed = 0; // this keystroke is answered: its fallback stands down
    let text: string | null = null;
    try {
      text = e.clipboardData?.getData("text/plain") ?? null;
    } catch {
      text = null;
    }
    paste(text);
  });
  return {
    armKeyPaste() {
      const mine = ++seq;
      armed = mine;
      later(() => {
        if (armed !== mine) return;
        armed = 0;
        paste(null);
      });
    },
  };
}
