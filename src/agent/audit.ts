/**
 * The agent audit trail: one record per write call, appended by Rust to
 * `<app data>/agent/audit.jsonl` (0600, rotated at 5 MiB; agent_ipc.rs).
 *
 * A record says who did what kind of thing to which ids and how it ended. It
 * never carries parameter values, names, labels or paths: those are document
 * content (or the user's file system), and a log that copies them is a second
 * place for them to leak from.
 */

export interface AuditRecord {
  at: string;
  client: string;
  tool: string;
  /** The answer's code: "ok", or the refusal code. */
  code: string;
  /** doc.apply: the op kinds, in order ("feature.add:fillet", "param.set"). */
  ops?: string[];
  /** Feature ids the call created or touched (ids are ours, not content). */
  ids?: string[];
  approval?: "required" | "allowed" | "allowedForSession" | "denied" | "expired";
}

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
