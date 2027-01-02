// i18n-ignore-file the refusal messages here are read by an agent over MCP; the chip's own words go through t() in ui/agentChips.ts
/**
 * What an agent may do without asking, and the approvals it waits on when not.
 *
 * Every document edit is undoable, so asking is about CONSENT, not recovery
 * (plan 5.1, Thomas's decision 2). An agent asks before it:
 *   1. changes something it did not make: a feature without its provenance, a
 *      parameter it did not create this run, an undo across the user's step;
 *   2. inserts mid-timeline (`at.before`), which changes what follows;
 *   3. writes outside the document: a save or an export, ALWAYS, grant or not.
 * Free: adding at the end, new parameters, editing or deleting what it made,
 * undoing its own steps, reads, view_show.
 *
 * "Allow for this session" turns 1 and 2 free for that client until Stop, a
 * document replace or a restart. It never turns 3 free.
 *
 * An approval never blocks the call that raised it (a client's per-tool
 * timeout would turn a thinking user into a broken tool): the call answers
 * `approvalRequired` at once, and `approval_wait` polls, 45 s at a time.
 */

import type { ToolResult } from "./result";
import { fail } from "./result";

export type ApprovalKind = "edit" | "undo" | "save" | "export";
export type Decision = "allow" | "session" | "deny";

export interface PendingApproval {
  id: string;
  client: string;
  kind: ApprovalKind;
  /** What it will do, in plain words, one line per op. Document text in here
   *  is DATA: the chip renders it as text, never as markup. */
  lines: string[];
  createdAt: number;
  /** The document generation the request was checked against. The user is
   *  approving that document; once it moves, the request is stale. */
  generation: number;
  state: "pending" | "running" | "done";
  /** What the user answered, once they have (for the audit). */
  decision?: Decision;
  outcome?: ToolResult;
}

/** Plan 3.4: a parked approval lapses after ten minutes. */
export const APPROVAL_TTL_MS = 10 * 60 * 1000;
/** Plan 3.4: approval_wait blocks at most this long per call. */
export const WAIT_MS = 45_000;

interface Entry extends PendingApproval {
  run: (decision: Decision) => Promise<ToolResult>;
  waiters: (() => void)[];
}

export class Approvals {
  private entries = new Map<string, Entry>();
  private listeners = new Set<() => void>();
  private seq = 0;

  constructor(
    private generation: () => number,
    private now: () => number = () => Date.now(),
    /** Called with the client when the user picks "Allow for this session". */
    private grant: (client: string) => void = () => {},
  ) {}

  /** Park a request until the user answers. `run` performs it, re-checking
   *  everything against the document as it is then. */
  park(p: { client: string; kind: ApprovalKind; lines: string[]; run: (decision: Decision) => Promise<ToolResult> }): PendingApproval {
    const id = `a${++this.seq}-${Math.random().toString(36).slice(2, 8)}`;
    const e: Entry = { ...p, id, createdAt: this.now(), generation: this.generation(), state: "pending", waiters: [] };
    this.entries.set(id, e);
    this.emit();
    return e;
  }

  /** The approvals waiting on the user, oldest first. */
  pending(): PendingApproval[] {
    this.sweep();
    return [...this.entries.values()].filter((e) => e.state === "pending");
  }

  /** The approval `id`, in any state, until it is collected. */
  get(id: string): PendingApproval | undefined {
    return this.entries.get(id);
  }

  /** The user answered. An approval whose document moved on, or that has
   *  lapsed, is not run whatever the answer. */
  async decide(id: string, decision: Decision): Promise<void> {
    this.sweep();
    const e = this.entries.get(id);
    if (!e || e.state !== "pending") return;
    e.decision = decision;
    if (decision === "deny") {
      this.finish(e, fail("approvalDenied", "the user declined this"));
      return;
    }
    if (decision === "session" && (e.kind === "edit" || e.kind === "undo")) this.grant(e.client);
    e.state = "running";
    this.emit();
    let outcome: ToolResult;
    try {
      outcome = await e.run(decision);
    } catch (err) {
      outcome = fail("toolThrew", err instanceof Error ? err.message : String(err));
    }
    this.finish(e, outcome);
  }

  /** approval_wait: the outcome once there is one (and the approval is then
   *  forgotten), or approvalPending after `timeoutMs`. */
  async wait(id: string, timeoutMs = WAIT_MS): Promise<ToolResult> {
    this.sweep();
    const e = this.entries.get(id);
    if (!e) return fail("approvalUnknown", `no approval ${id}: it was answered and collected already, or never existed`);
    if (e.state !== "done") {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        e.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (e.state !== "done") {
      return fail("approvalPending", e.state === "running"
        ? "the user allowed it and it is running now; call approval_wait again"
        : "the user has not answered yet; call approval_wait again", { details: { id } });
    }
    this.entries.delete(id);
    return e.outcome!;
  }

  /** Stop, a document replaced: every pending approval ends with `code`. */
  cancelAll(code: string, message: string): void {
    for (const e of this.entries.values()) if (e.state === "pending") this.finish(e, fail(code, message));
  }

  /** Lapse what is too old or asked about a document that has moved on. */
  sweep(): void {
    const gen = this.generation();
    const t = this.now();
    for (const e of this.entries.values()) {
      if (e.state === "done" && t - e.createdAt > APPROVAL_TTL_MS) this.entries.delete(e.id); // never collected
      if (e.state !== "pending") continue;
      if (e.generation !== gen) {
        this.finish(e, fail("approvalExpired", "the document changed after this was asked, so the user's answer would be about a different document: read it again and ask again"));
      } else if (t - e.createdAt > APPROVAL_TTL_MS) {
        this.finish(e, fail("approvalExpired", "nobody answered within 10 minutes; ask again"));
      }
    }
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private finish(e: Entry, outcome: ToolResult) {
    e.state = "done";
    e.outcome = outcome;
    for (const w of e.waiters.splice(0)) w();
    this.emit();
  }

  private emit() {
    for (const fn of this.listeners) fn();
  }
}
