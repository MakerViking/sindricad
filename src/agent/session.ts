/**
 * Who is talking to the bridge, as far as the app can tell.
 *
 * The MCP shim connects once per call, so there is no connection to hold on to:
 * a session is the client's self-reported name (`clientInfo.name`, display and
 * provenance only, never a security boundary) and what the app remembers about
 * it for this run: when it last called, whether the user granted it edits to
 * their own work, which parameters it created, and its recent write times for
 * the rate limit.
 */

export interface AgentSession {
  client: string;
  lastSeen: number;
  /** "Allow for this session": edits to the user's features and parameters
   *  stop asking. Never covers a save or an export. */
  grant: boolean;
  /** Parameters this client created this run (a parameter carries no
   *  provenance in the document, so after a restart they count as the user's). */
  params: Set<string>;
  /** Features (and sketches) this client created this run, on the document
   *  open now. The ONLY thing that makes a feature "its own" (plan 5.1: "this
   *  agent session"). The document's saved `agentProvenance` is NOT read for
   *  that: it is file content, so a crafted file could mark the user's
   *  features as made by "Claude Code" and have them deleted without asking,
   *  and a feature from yesterday's session is not this session's either. The
   *  overlay stays what it was for: the timeline's "made by" badge. Feature ids
   *  are never reused within a document (DocumentStore.idFloor), so an id in
   *  here cannot come to name a feature the user made later. */
  features: Set<string>;
  /** Whether Rust said edits were on, as of this client's last call. */
  writes: boolean;
  /** Times of recent write calls, newest last (limit: WRITES_PER_SECOND). */
  writeTimes: number[];
}

/** Plan 5.4: more than this many write calls in a second is refused. */
export const WRITES_PER_SECOND = 10;

/** What a client that does not say its name is called (shown to the user). */
export const UNNAMED_CLIENT = "MCP client";

export class Sessions {
  private map = new Map<string, AgentSession>();
  private listeners = new Set<() => void>();

  constructor(private now: () => number = () => Date.now()) {}

  /** The session for `client`, noted as seen now. */
  touch(client: string | null | undefined, writes: boolean): AgentSession {
    const name = client?.trim() || UNNAMED_CLIENT;
    let s = this.map.get(name);
    if (!s) {
      s = { client: name, lastSeen: 0, grant: false, params: new Set(), features: new Set(), writes, writeTimes: [] };
      this.map.set(name, s);
    }
    s.lastSeen = this.now();
    s.writes = writes;
    this.emit();
    return s;
  }

  /** Clients seen in the last `withinMs`, most recent first. */
  active(withinMs: number): AgentSession[] {
    const since = this.now() - withinMs;
    return [...this.map.values()].filter((s) => s.lastSeen >= since).sort((a, b) => b.lastSeen - a.lastSeen);
  }

  /** Milliseconds until `s` may write again, or 0 when it may now. */
  retryAfter(s: AgentSession): number {
    const t = this.now();
    s.writeTimes = s.writeTimes.filter((x) => t - x < 1000);
    if (s.writeTimes.length < WRITES_PER_SECOND) {
      s.writeTimes.push(t);
      return 0;
    }
    return 1000 - (t - s.writeTimes[0]!);
  }

  /** Stop, a document replaced: every "allow for this session" is withdrawn. */
  clearGrants(): void {
    for (const s of this.map.values()) s.grant = false;
    this.emit();
  }

  /** A document replaced: what a client created belonged to the old one. */
  forgetDocument(): void {
    for (const s of this.map.values()) {
      s.grant = false;
      s.params.clear();
      s.features.clear();
    }
    this.emit();
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit() {
    for (const fn of this.listeners) fn();
  }
}
