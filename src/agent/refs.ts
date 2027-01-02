// i18n-ignore-file every message here is read by an agent over MCP, never shown in the UI
/**
 * References an agent may store in the document: only ones this app handed out.
 *
 * A model's worst failure here is inventing a fingerprint, and an invented
 * fingerprint RESOLVES: `by:"match"` is a nearest-neighbour search that always
 * returns its best candidate (a 2.7 billion x area error once passed). So a
 * write takes a `match` reference, or the inner fingerprint of an `ofFace` /
 * `tangentChain`, only when this app session issued it from geom_query (or a
 * doc_apply's `resolved`). That is a structural guard, not a heuristic: no
 * threshold to calibrate, and no false refusal of a reference used as given.
 *
 * `by:"nearest"` is refused outright in writes (26 of 187 picks bound the wrong
 * edge on the labelled corpus, with nothing said). `normal`, `axis` and `all`
 * carry no fingerprint to invent, so they pass; the pre-flight reports how many
 * entities each one matched.
 */

import type { CadDocument, EdgeFingerprint, FaceFingerprint, Selector } from "../types";
import type { GeometryBackend } from "../geometry/client";
import { refuse } from "./result";

/** One entity as geom_query returns it, which is also how a write names one. */
export interface AgentRef {
  body: string;
  sel: Record<string, unknown>;
  createdBy?: string;
}

/** Key order independent JSON, so an fp a model re-serialised with its keys in
 *  another order is still recognised as the one we issued. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

export class IssuedRefs {
  private keys = new Set<string>();
  private era = 0;

  /** Which document the references are of: clear() moves it on, so a reply
   *  that was asked for before is not noted after. */
  get epoch(): number {
    return this.era;
  }

  /** The document was replaced: what was handed out named the old one's
   *  geometry, and would resolve to something on the new one. */
  clear(): void {
    this.keys.clear();
    this.era++;
  }

  private static key(kind: unknown, body: unknown, fp: unknown): string {
    return canonical({ kind, body, fp });
  }

  /** Remember every `match` reference in a geom_query reply. */
  noteQueryReply(result: unknown): void {
    const results = (result as { results?: { entities?: unknown[] }[] } | null)?.results;
    for (const r of Array.isArray(results) ? results : []) {
      for (const e of Array.isArray(r.entities) ? r.entities : []) this.noteEntity(e);
    }
  }

  noteEntity(e: unknown): void {
    const ent = e as { body?: unknown; sel?: { kind?: unknown; by?: unknown; fp?: unknown } } | null;
    if (!ent?.sel || ent.sel.by !== "match" || !ent.sel.fp) return;
    this.keys.add(IssuedRefs.key(ent.sel.kind, ent.body, ent.sel.fp));
  }

  has(kind: "face" | "edge", body: string, fp: unknown): boolean {
    return this.keys.has(IssuedRefs.key(kind, body, fp));
  }

  /** The body this fingerprint WAS issued on, when it was issued on another
   *  one than the reference says (a lid's face sent with the box's id). */
  issuedOn(kind: "face" | "edge", fp: unknown, bodies: Iterable<string>): string | null {
    for (const b of bodies) if (this.has(kind, b, fp)) return b;
    return null;
  }

  get size(): number {
    return this.keys.size;
  }
}

const FIX_QUERY = 'call geom_query and pass a reference from its result verbatim';

/** The fingerprint inside an `ofFace` face / `tangentChain` seed: the whole
 *  reference geom_query returned, or its bare fp (the query op takes both). */
function innerFp(v: unknown): unknown {
  const o = v as { by?: unknown; fp?: unknown; sel?: unknown } | null;
  if (o && typeof o === "object" && o.sel && typeof o.sel === "object") return innerFp(o.sel); // the whole entity
  return o && typeof o === "object" && o.by === "match" && o.fp ? o.fp : v;
}

/** The part of a reference that carries a fingerprint this app did not hand
 *  out ("sel", "sel.face", "sel.seed"), or null when it carries none: the same
 *  forms toSelector judges, for a reference that is shown and not stored. */
export function unissuedPart(ref: { body?: string; sel: Record<string, unknown> }, issued: IssuedRefs): string | null {
  const { sel } = ref;
  const body = ref.body ?? "";
  switch (sel.by) {
    case "match": return issued.has(sel.kind as "face" | "edge", body, sel.fp) ? null : "sel";
    case "ofFace": return issued.has("face", body, innerFp(sel.face)) ? null : "sel.face";
    case "tangentChain": return issued.has("edge", body, innerFp(sel.seed)) ? null : "sel.seed";
  }
  return null;
}

/**
 * The selector a feature stores for `ref`, or a refusal naming `path`.
 * `want` is the entity kind the field takes (a fillet's edges, a shell's faces).
 */
export function toSelector(ref: AgentRef, want: "face" | "edge", issued: IssuedRefs, op: number, path: string, bodies: ReadonlySet<string>): Selector {
  const sel = ref.sel;
  const at = { op, path };
  if (sel.kind !== want) {
    refuse("badRequest", `${path} takes ${want} references; this one is a ${String(sel.kind)}`, { at });
  }
  const body = ref.body;
  if (!bodies.has(body)) {
    refuse("unknownBody", `${path}.body: there is no body ${JSON.stringify(body)} in the model as built now (a body this batch makes gets its id from the build after it, so reference its faces in a second doc_apply)`, {
      at,
      fix: "call doc_read for the body ids, then geom_query for the reference",
    });
  }
  /** Refuse an fp this app did not issue for `body`, saying where it WAS issued. */
  const notIssued = (kind: "face" | "edge", fp: unknown, where: string): never => {
    const other = issued.issuedOn(kind, fp, bodies);
    return refuse("unknownReference", other
      ? `${where} was handed out for body ${other}, not ${body}: a fingerprint resolves on whatever body it is sent to`
      : `${where} is not a reference this app handed out: an invented or edited fingerprint resolves to something rather than failing, so edits take only issued ones`,
      { at, fix: other ? `send it with "body": "${other}"` : FIX_QUERY });
  };
  switch (sel.by) {
    case "match":
      if (!issued.has(want, body, sel.fp)) notIssued(want, sel.fp, path);
      return { kind: want, by: "match", fp: sel.fp, ...(sel.nth !== undefined ? { nth: sel.nth } : {}), body } as Selector;
    case "ofFace": {
      const fp = innerFp(sel.face);
      if (!issued.has("face", body, fp)) notIssued("face", fp, `${path}.sel.face`);
      return { kind: "edge", by: "ofFace", face: fp as FaceFingerprint, body };
    }
    case "tangentChain": {
      const fp = innerFp(sel.seed);
      if (!issued.has("edge", body, fp)) notIssued("edge", fp, `${path}.sel.seed`);
      return { kind: "edge", by: "tangentChain", seed: fp as EdgeFingerprint, body };
    }
    case "normal":
      return { kind: "face", by: "normal", dir: sel.dir as [number, number, number], body };
    case "axis":
      return { kind: "edge", by: "axis", axis: sel.axis as "X" | "Y" | "Z", body };
    case "all":
      return { kind: want, by: "all", body } as Selector;
    default:
      return refuse("badRequest", `${path}.sel.by ${JSON.stringify(sel.by)} cannot be stored in an edit`, { at, fix: FIX_QUERY });
  }
}

/** Where each reference of a batch came from, for the pre-flight and the answer. */
export interface UsedRef {
  op: number;
  field: string;
  sel: Selector;
}

export interface Resolved {
  op: number;
  field: string;
  count: number;
  refs: unknown[];
}

/**
 * Resolve every reference a batch stores against the model as it is BUILT now,
 * strictly: an implausible `match` (the sidecar's `matchImplausible`) or a
 * reference that matches nothing refuses the batch, with what it would have
 * bound to. What each one bound to comes back for the answer, and is issued.
 */
export async function preflight(
  geometry: GeometryBackend,
  doc: CadDocument,
  used: UsedRef[],
  issued: IssuedRefs,
): Promise<Resolved[]> {
  if (!used.length) return [];
  if (!geometry.queryForAgent) {
    return refuse("unsupported", "this geometry backend cannot check references (VITE_GEOM=rust)");
  }
  const items = used.map((u, i) => {
    const { body, ...sel } = u.sel as Selector & { body?: string };
    return { id: `r${i}`, kind: sel.kind, ...(body ? { body } : {}), sel };
  });
  const epoch = issued.epoch;
  const r = await geometry.queryForAgent(doc, items);
  if (!r.ok) {
    return refuse(r.code ?? "queryFailed", `a reference could not be checked: ${r.message ?? "query failed"}`, { fix: FIX_QUERY });
  }
  const results = (r.result as { results?: { ok?: boolean; count?: number; entities?: unknown[]; code?: string; error?: string; match?: unknown; diagnostics?: unknown }[] }).results ?? [];
  return used.map((u, i) => {
    const res = results[i];
    const at = { op: u.op, path: u.field };
    if (!res?.ok) {
      refuse(res?.code === "matchImplausible" ? "matchImplausible" : (res?.code ?? "unknownReference"),
        `${u.field} does not resolve plausibly on the model as it is now: ${res?.error ?? "no answer"}`,
        { at, fix: FIX_QUERY, details: { match: res?.match, diagnostics: res?.diagnostics } });
    }
    if (!res!.count) refuse("unknownReference", `${u.field} matches nothing on the model as it is now`, { at, fix: FIX_QUERY });
    // A match that only resolved by falling back to the nearest candidate: the
    // geometry it was taken from has changed (an edit since geom_query). It
    // may well bind the right entity, but nothing says so, and an edit is not
    // the place to find out.
    const lossy = (Array.isArray(res!.diagnostics) ? res!.diagnostics : []).some((d) => (d as { lossy?: boolean }).lossy);
    if (lossy) {
      refuse("staleReference", `${u.field} was taken from the model before it changed, and now only resolves to its nearest candidate`, {
        at, fix: "call geom_query again and pass the reference it returns now", details: { diagnostics: res!.diagnostics },
      });
    }
    if (issued.epoch === epoch) for (const e of res!.entities ?? []) issued.noteEntity(e);
    return { op: u.op, field: u.field, count: res!.count!, refs: res!.entities ?? [] };
  });
}
