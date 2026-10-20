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

  get size(): number {
    return this.keys.size;
  }
}

const FIX_QUERY = 'call geom_query and pass a reference from its result verbatim';

/** The fingerprint inside an `ofFace` face / `tangentChain` seed: the whole
 *  reference geom_query returned, or its bare fp (the query op takes both). */
function innerFp(v: unknown): unknown {
  const o = v as { by?: unknown; fp?: unknown } | null;
  return o && typeof o === "object" && o.by === "match" && o.fp ? o.fp : v;
}

/**
 * The selector a feature stores for `ref`, or a refusal naming `path`.
 * `want` is the entity kind the field takes (a fillet's edges, a shell's faces).
 */
export function toSelector(ref: AgentRef, want: "face" | "edge", issued: IssuedRefs, op: number, path: string): Selector {
  const sel = ref.sel;
  const at = { op, path };
  if (sel.kind !== want) {
    refuse("badRequest", `${path} takes ${want} references; this one is a ${String(sel.kind)}`, { at });
  }
  const body = ref.body;
  switch (sel.by) {
    case "match":
      if (!issued.has(want, body, sel.fp)) {
        refuse("unknownReference", `${path} is not a reference this app handed out: an invented or edited fingerprint resolves to something rather than failing, so edits take only issued ones`, { at, fix: FIX_QUERY });
      }
      return { kind: want, by: "match", fp: sel.fp, ...(sel.nth !== undefined ? { nth: sel.nth } : {}), body } as Selector;
    case "ofFace": {
      const fp = innerFp(sel.face);
      if (!issued.has("face", body, fp)) refuse("unknownReference", `${path}.sel.face is not a face reference this app handed out`, { at, fix: FIX_QUERY });
      return { kind: "edge", by: "ofFace", face: fp as FaceFingerprint, body };
    }
    case "tangentChain": {
      const fp = innerFp(sel.seed);
      if (!issued.has("edge", body, fp)) refuse("unknownReference", `${path}.sel.seed is not an edge reference this app handed out`, { at, fix: FIX_QUERY });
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
    for (const e of res!.entities ?? []) issued.noteEntity(e);
    return { op: u.op, field: u.field, count: res!.count!, refs: res!.entities ?? [] };
  });
}
