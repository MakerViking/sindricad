/**
 * The agent audit trail: one record per write call, appended by Rust to
 * `<app data>/agent/audit.jsonl` (0600, rotated at 5 MiB; agent_ipc.rs).
 *
 * A record says who did what kind of thing to which ids and how it ended. It
 * never carries parameter values, names, labels or paths: those are document
 * content (or the user's file system), and a log that copies them is a second
 * place for them to leak from.
 *
 * A call that had to ask writes `approval: "required"` when it asks, and a
 * second record under the same tool when the user allows it and it runs: that
 * one says what the edit did, whether or not the agent ever collects it.
 */

import type { Decision } from "./policy";

export interface AuditRecord {
  at: string;
  client: string;
  tool: string;
  /** The answer's code: "ok", the refusal code, or "toolThrew". */
  code: string;
  /** doc.apply: the op kinds, in order ("feature.add:fillet", "param.set"). */
  ops?: string[];
  /** Feature ids the call created or touched (ids are ours, not content). */
  ids?: string[];
  /** "allowedForSession" is also what a call carries that needed consent and
   *  ran on the grant the user gave earlier. */
  approval?: "required" | "allowed" | "allowedForSession" | "denied" | "expired";
}

/** The user's answer, as the log words it. */
export const DECISION_AUDIT: Record<Decision, NonNullable<AuditRecord["approval"]>> = {
  allow: "allowed",
  session: "allowedForSession",
  deny: "denied",
};

export type AuditSink = (r: AuditRecord) => void;

/** The Tauri sink. Failures are reported to the console, never to the agent:
 *  an edit that landed is not undone because its log line could not be
 *  written, and the agent has no use for the reason. */
export function tauriAuditSink(): AuditSink {
  return (record) => {
    void import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke("agent_audit", { record }))
      .catch((e) => console.warn("agent audit not written:", e));
  };
}
