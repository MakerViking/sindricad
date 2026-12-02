// What the user sees of an agent: who is connected and whether it can edit,
// with Stop beside it, and every request that needs their consent, as a
// NON-modal chip they answer when they choose. Never a native dialog: those
// block the webview's event loop with no one guaranteed to be there, and an
// approval that blocks would hold the agent's call past its client's timeout.
//
// Everything an agent sent (its client name) and everything the document holds
// (feature and parameter names, inside the request lines) is DATA here: set as
// textContent, never as markup.

import type { Approvals, Decision, PendingApproval } from "../agent/policy";
import type { Sessions } from "../agent/session";
import { t } from "../i18n";

/** An agent counts as connected for this long after its last call: the MCP
 *  shim connects once per call, so there is no connection to watch. */
export const CONNECTED_MS = 2 * 60 * 1000;

export interface AgentChipsDeps {
  sessions: Sessions;
  approvals: Approvals;
  /** The kill switch (AgentState.stop). Resolves when Rust has turned edits
   *  off and rotated the token. */
  stop: () => Promise<void>;
  /** Shown after Stop, and when it fails. */
  notify: (message: string, kind: "info" | "error") => void;
  /** A client whose chips another surface shows right now: the in-app
   *  assistant's panel, while it is open, shows its own approvals inline. */
  shownElsewhere?: (client: string) => boolean;
}

export class AgentChips {
  readonly el: HTMLElement;
  private timer: number | null = null;

  constructor(host: HTMLElement, private deps: AgentChipsDeps) {
    this.el = document.createElement("div");
    this.el.className = "agent-dock";
    host.appendChild(this.el);
    deps.sessions.onChange(() => this.render());
    deps.approvals.onChange(() => this.render());
    this.render();
  }

  render(): void {
    this.el.innerHTML = "";
    const elsewhere = this.deps.shownElsewhere ?? (() => false);
    const active = this.deps.sessions.active(CONNECTED_MS);
    for (const s of active) if (!elsewhere(s.client)) this.el.appendChild(this.connected(s.client, s.writes));
    for (const p of this.deps.approvals.pending()) if (!elsewhere(p.client)) this.el.appendChild(this.approval(p));
    this.el.hidden = !this.el.children.length;
    // "connected" lapses with time, not with an event: look again when the
    // oldest one would
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = active.length ? window.setTimeout(() => this.render(), 15_000) : null;
  }

  private connected(client: string, canEdit: boolean): HTMLElement {
    const chip = document.createElement("div");
    chip.className = "agent-chip agent-connected";
    chip.setAttribute("role", "status");
    const dot = document.createElement("span");
    dot.className = `agent-dot${canEdit ? " agent-dot-edit" : ""}`;
    const who = document.createElement("span");
    who.className = "agent-who";
    who.textContent = t("agent.chip.connected", { client });
    const mode = document.createElement("span");
    mode.className = "agent-mode";
    mode.textContent = canEdit ? t("agent.chip.canEdit") : t("agent.chip.readOnly");
    chip.append(dot, who, mode);
    if (canEdit) {
      const stop = document.createElement("button");
      stop.className = "agent-stop";
      stop.textContent = t("agent.chip.stop");
      stop.title = t("agent.chip.stopTitle");
      stop.addEventListener("click", async () => {
        stop.disabled = true;
        try {
          await this.deps.stop();
          this.deps.notify(t("agent.chip.stopped"), "info");
        } catch (e) {
          this.deps.notify(t("agent.chip.stopFailed", { reason: e instanceof Error ? e.message : String(e) }), "error");
        } finally {
          this.render();
        }
      });
      chip.appendChild(stop);
    }
    return chip;
  }

  private approval(p: PendingApproval): HTMLElement {
    const card = document.createElement("div");
    card.className = "agent-chip agent-approval";
    card.setAttribute("role", "group");
    card.setAttribute("aria-label", t("agent.approval.group", { client: p.client }));
    card.dataset.approval = p.id;
    const title = document.createElement("div");
    title.className = "agent-approval-title";
    title.textContent = t("agent.approval.title", { client: p.client });
    const list = document.createElement("ul");
    list.className = "agent-approval-lines";
    for (const line of p.lines) {
      const li = document.createElement("li");
      li.textContent = line;
      list.appendChild(li);
    }
    const actions = document.createElement("div");
    actions.className = "agent-approval-actions";
    const buttons: HTMLButtonElement[] = [];
    const button = (cls: string, label: string, decision: Decision, hint?: string) => {
      const b = document.createElement("button");
      b.className = `agent-btn ${cls}`;
      b.textContent = label;
      if (hint) b.title = hint;
      buttons.push(b);
      b.addEventListener("click", () => {
        for (const x of buttons) x.disabled = true;
        title.textContent = t("agent.approval.running");
        void this.deps.approvals.decide(p.id, decision);
      });
      actions.appendChild(b);
    };
    button("agent-allow", t("agent.approval.allow"), "allow");
    // a save or an export asks every time: there is nothing to grant
    if (p.kind === "edit" || p.kind === "undo") {
      button("agent-allow-session", t("agent.approval.allowSession"), "session", t("agent.approval.allowSessionHint", { client: p.client }));
    }
    button("agent-deny", t("agent.approval.deny"), "deny");
    // Escape on the card is Deny, the way it closes every other question
    card.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      void this.deps.approvals.decide(p.id, "deny");
    });
    card.append(title, list, actions);
    return card;
  }
}
