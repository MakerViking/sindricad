// i18n-ignore-file every message here is read by an agent over MCP, never shown in the UI
/** What every agent tool answers, and the refusal an op raises to stop a batch. */

export type ToolResult =
  | { ok: true; result: unknown }
  | { ok: false; error: { code: string; message: string; at?: { op: number; path: string }; fix?: string; details?: unknown } };

export interface Refusal {
  code: string;
  message: string;
  /** Which op and which field, so a model can point at what to repair. */
  at?: { op: number; path: string };
  /** The concrete next call that would work, when there is one. */
  fix?: string;
  details?: unknown;
}

export const fail = (code: string, message: string, extra: Omit<Refusal, "code" | "message"> = {}): ToolResult => ({
  ok: false,
  error: { code, message, ...extra },
});

export const refused = (r: Refusal): ToolResult => ({ ok: false, error: r });

/** Thrown inside a batch to refuse it. Nothing is written: the transaction's
 *  draft is dropped (DocumentStore.transact rejects on a throw). */
export class OpRefusal extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusal.message);
  }
}

/** A function declaration, not an arrow: only those narrow the code after a
 *  call that never returns. */
export function refuse(code: string, message: string, extra: Omit<Refusal, "code" | "message"> = {}): never {
  throw new OpRefusal({ code, message, ...extra });
}
