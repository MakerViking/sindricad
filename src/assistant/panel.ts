// The in-app assistant's panel (Labs): docked on the right like the other tool
// panels, a chat whose model drives the open document through the same action
// layer as an MCP client. Rust runs the loop (src-tauri/src/assistant); this
// file only shows it and passes on what the user types and decides.
//
// What it shows, top to bottom: the model and what the conversation has cost so
// far (an estimate, with the date of the prices), a line when edits are off,
// the conversation (the user's words, the assistant's replies as minimal
// markdown, one row per tool call, approval cards inline), what ended a turn
// with the button that carries on, "Undo this turn", and the input with Send
// or Stop.
//
// Everything a model or a document wrote is DATA here: replies go through
// markdown.ts (textContent only), approval lines and tool labels through
// textContent. Nothing is ever set as markup except our own icons.

import { t, hasKey } from "../i18n";
import { icon } from "../ui/icons";
import type { Approvals, Decision, PendingApproval } from "../agent/policy";
import type { UndoMeta } from "../document/store";
import { renderMarkdown } from "./markdown";
import {
  ASSISTANT_CLIENT, PRESETS, asCmdError, presetOf,
  type AssistantApi, type AssistantEvent, type CmdError, type KeyStatus, type Provider, type Settings, type View,
} from "./client";

/** What the panel needs of the document: the generation the user is looking at,
 *  and the undo stack, for "Undo this turn". */
export interface PanelStore {
  readonly generation: number;
  peekUndo(): UndoMeta | null;
  undoHistory(n: number): UndoMeta[];
  undo(): void;
}

export interface AssistantPanelDeps {
  api: AssistantApi;
  store: PanelStore;
  approvals: Approvals;
  /** This build offers agent edits at all (bridge.AGENT_WRITES_AVAILABLE). */
  writesAvailable: boolean;
  /** Settings, for "Let AI agents edit documents" and Labs. */
  openSettings: () => void;
  /** Shown or hidden: the MCP chip leaves the assistant to this panel while
   *  it is shown. */
  onVisibility?: (shown: boolean) => void;
  /** A new conversation is a new session: "Allow for this session" given to
   *  the assistant ends with the old one. */
  endSession?: () => void;
}

/** The undo actor the assistant's steps carry (store.transact). */
const ACTOR = `agent:${ASSISTANT_CLIENT}`;

interface Turn {
  el: HTMLElement;
  /** the reply being written, when the last thing in the turn is text */
  text: { el: HTMLElement; raw: string } | null;
  rows: Map<string, HTMLElement>;
  /** what was on top of the undo stack when the turn started */
  marker: UndoMeta | null;
  /** ... and when it ended, with the steps between: "Undo this turn" acts
   *  only while the stack still ends exactly there */
  end?: { top: UndoMeta | null; steps: number };
  undoBtn?: HTMLButtonElement;
  undone?: boolean;
  wait: HTMLElement | null;
}

/** An element with its classes (a list, so a class list never reads as prose
 *  to the i18n lint) and, optionally, its text. */
const el = (tag: string, cls: string | string[] = "", text?: string): HTMLElement => {
  const e = document.createElement(tag);
  const className = Array.isArray(cls) ? cls.join(" ") : cls;
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
};

const button = (cls: string | string[], label: string, onClick: () => void): HTMLButtonElement => {
  const b = el("button", cls, label) as HTMLButtonElement;
  b.addEventListener("click", onClick);
  return b;
};

/** The words for a code, or `fallback` when there are none. */
function worded(prefix: string, code: string | null | undefined, fallback: string, params?: Record<string, string | number>): string {
  const key = `${prefix}.${code ?? ""}`;
  return code && hasKey(key) ? t(key, params) : fallback;
}

export class AssistantPanel {
  readonly root: HTMLElement;
  private meta: HTMLElement;
  private writesNote: HTMLElement;
  private body: HTMLElement;
  private log: HTMLElement;
  private setupEl: HTMLElement;
  private input: HTMLTextAreaElement;
  private sendBtn: HTMLButtonElement;
  private shown = false;
  private mode: "chat" | "setup" = "chat";
  private view: View | null = null;
  private key: KeyStatus | null = null;
  private conversationId: string | null = null;
  private busy = false;
  private turn: Turn | null = null;
  /** every turn shown, for their "Undo this turn" buttons */
  private turns: Turn[] = [];
  private spent = 0;
  private costKnown = true;
  private writes = false;
  /** approval id -> its inline card */
  private cards = new Map<string, { card: HTMLElement; answered: Decision | null }>();
  private unlisten: (() => void) | null = null;

  constructor(private deps: AssistantPanelDeps) {
    this.root = el("div", ["tool-panel", "assistant-panel"]);
    this.root.setAttribute("data-panel", "assistant");
    this.root.setAttribute("role", "complementary");
    this.root.setAttribute("aria-label", t("assistant.title"));
    this.root.hidden = true;

    const head = el("div", "assistant-head");
    const mark = el("span", "assistant-mark");
    mark.innerHTML = icon("assistant"); // our own static SVG
    const title = el("span", ["tool-panel-title", "assistant-title"], t("assistant.title"));
    const labs = el("span", "assistant-labs", t("assistant.labs"));
    const actions = el("span", "assistant-actions");
    actions.append(
      this.iconButton("plus", t("assistant.new"), () => void this.newConversation()),
      this.iconButton("properties", t("assistant.setup.open"), () => this.setMode(this.mode === "setup" ? "chat" : "setup")),
      this.iconButton("close", t("common.close"), () => this.hide()),
    );
    head.append(mark, title, labs, actions);

    this.meta = el("div", "assistant-meta");
    this.writesNote = el("div", ["assistant-note", "assistant-writes-note"]);
    this.writesNote.hidden = true;
    this.body = el("div", "assistant-body");
    this.log = el("div", "assistant-log");
    this.log.setAttribute("aria-live", "polite");
    this.setupEl = el("div", "assistant-setup");
    this.body.append(this.log, this.setupEl);

    const foot = el("div", "assistant-input");
    this.input = el("textarea", "assistant-text") as HTMLTextAreaElement;
    this.input.setAttribute("rows", "3");
    this.input.setAttribute("aria-label", t("assistant.input.label"));
    this.input.setAttribute("placeholder", t("assistant.input.placeholder"));
    this.input.addEventListener("keydown", (e) => {
      const k = e as KeyboardEvent;
      // the app's shortcuts stay out of a text box (isEditableTarget); Enter
      // sends, Shift+Enter is a new line
      if (k.key === "Enter" && !k.shiftKey && !k.isComposing) {
        k.preventDefault();
        void this.send();
      }
    });
    this.sendBtn = button(["agent-btn", "agent-allow", "assistant-send"], t("assistant.send"), () => void (this.busy ? this.stop() : this.send()));
    foot.append(this.input, this.sendBtn);

    this.root.append(head, this.meta, this.writesNote, this.body, foot);
    document.body.appendChild(this.root);

    deps.approvals.onChange(() => this.refreshCards());
  }

  private iconButton(name: Parameters<typeof icon>[0], label: string, onClick: () => void): HTMLButtonElement {
    const b = el("button", "assistant-icon") as HTMLButtonElement;
    b.innerHTML = icon(name); // our own static SVG
    b.title = label;
    b.setAttribute("aria-label", label);
    b.addEventListener("click", onClick);
    return b;
  }

  get isShown(): boolean {
    return this.shown;
  }

  async show(): Promise<void> {
    this.root.hidden = false;
    this.shown = true;
    this.deps.onVisibility?.(true);
    if (!this.unlisten) {
      try {
        this.unlisten = await this.deps.api.listen((e) => this.onEvent(e));
      } catch (e) {
        this.say("assistant-error", t("assistant.error.internal", { message: asCmdError(e).message }));
      }
    }
    await this.refresh();
    if (this.needsSetup()) this.setMode("setup");
    else this.setMode("chat");
    this.input.focus();
  }

  hide(): void {
    this.root.hidden = true;
    this.shown = false;
    this.deps.onVisibility?.(false);
  }

  toggle(): void {
    if (this.shown) this.hide();
    else void this.show();
  }

  /** Labs turned off: a running turn stops, and the panel goes. */
  async disabled(): Promise<void> {
    if (this.busy) await this.stop();
    this.hide();
  }

  private needsSetup(): boolean {
    const p = this.view?.settings.provider;
    return !p || !p.model;
  }

  private async refresh(): Promise<void> {
    try {
      this.view = await this.deps.api.get();
    } catch (e) {
      this.view = null;
      this.say("assistant-error", t("assistant.error.internal", { message: asCmdError(e).message }));
    }
    try {
      this.writes = this.deps.writesAvailable && (await this.deps.api.writesOn());
    } catch {
      this.writes = false;
    }
    this.renderMeta();
  }

  private renderMeta(): void {
    const v = this.view;
    const p = v?.settings.provider;
    if (!v || !p) {
      this.meta.textContent = t("assistant.meta.none");
    } else {
      const where = v.local ? t("assistant.meta.local", { host: v.host ?? "" }) : v.host ?? "";
      let cost: string;
      if (v.pricing?.kind === "local") cost = t("assistant.meta.free");
      else if (!this.costKnown || v.pricing?.kind !== "listed") cost = t("assistant.meta.noPrice");
      else cost = t("assistant.meta.cost", { cost: this.spent.toFixed(2), date: v.pricing.date });
      this.meta.textContent = t("assistant.meta.line", { model: p.model, where, cost });
    }
    // SINDRI_AGENT=off says more than "edits are off": nothing reaches the document
    const off = !!v?.agentDisabled;
    this.writesNote.hidden = this.writes && !off;
    this.writesNote.textContent = off ? t("assistant.agentDisabled")
      : this.deps.writesAvailable ? t("assistant.writesOff") : t("assistant.writesUnavailable");
  }

  private setMode(mode: "chat" | "setup"): void {
    this.mode = mode;
    this.log.hidden = mode !== "chat";
    this.setupEl.hidden = mode !== "setup";
    if (mode === "setup") void this.renderSetup();
  }

  // --- setup ------------------------------------------------------------------

  /** `saved`: say the settings were just saved (the form is rebuilt from them). */
  private async renderSetup(saved = false): Promise<void> {
    const s = this.view?.settings;
    const box = this.setupEl;
    box.innerHTML = "";
    if (!s) return;
    const preset = presetOf(s.provider);

    const presetSel = el("select", "assistant-preset") as HTMLSelectElement;
    for (const p of PRESETS) {
      const o = el("option", "", t(`assistant.preset.${p.id}`)) as HTMLOptionElement;
      o.value = p.id;
      if (p.id === preset.id) o.selected = true;
      presetSel.appendChild(o);
    }
    presetSel.value = preset.id;
    const url = el("input", "assistant-url") as HTMLInputElement;
    url.value = s.provider?.baseUrl ?? preset.baseUrl;
    const model = el("input", "assistant-model") as HTMLInputElement;
    // never filled in for the user (decision 9): suggestions only
    model.value = s.provider?.model ?? "";
    model.setAttribute("placeholder", t("assistant.setup.modelPlaceholder"));
    const suggest = el("div", "assistant-suggest");
    const fillSuggest = (id: string) => {
      suggest.innerHTML = "";
      const p = PRESETS.find((x) => x.id === id)!;
      for (const m of p.suggest) {
        suggest.appendChild(button(["agent-btn", "assistant-chip"], m, () => {
          model.value = m;
        }));
      }
    };
    fillSuggest(preset.id);
    presetSel.addEventListener("change", () => {
      const p = PRESETS.find((x) => x.id === presetSel.value)!;
      url.value = p.baseUrl;
      model.value = "";
      fillSuggest(p.id);
    });
    const effort = el("select", "assistant-effort") as HTMLSelectElement;
    for (const v of ["", "low", "medium", "high"]) {
      const o = el("option", "", t(`assistant.setup.effort.${v || "default"}`)) as HTMLOptionElement;
      o.value = v;
      if ((s.provider?.effort ?? "") === v) o.selected = true;
      effort.appendChild(o);
    }
    effort.value = s.provider?.effort ?? "";
    const tools = this.numberField(String(s.maxToolCalls));
    const usd = this.numberField(String(s.maxUsd));
    const out = this.numberField(String(s.maxOutputTokens));

    box.append(
      this.row(t("assistant.setup.provider"), presetSel),
      this.row(t("assistant.setup.url"), url),
      this.row(t("assistant.setup.model"), model),
      suggest,
      this.row(t("assistant.setup.effort.label"), effort),
      this.row(t("assistant.setup.maxToolCalls"), tools),
      this.row(t("assistant.setup.maxUsd"), usd),
      this.row(t("assistant.setup.maxOutput"), out),
    );
    const status = el("div", "assistant-setup-status", saved ? t("assistant.setup.saved") : "");
    const save = button(["agent-btn", "agent-allow", "assistant-save"], t("assistant.setup.save"), async () => {
      const p = PRESETS.find((x) => x.id === presetSel.value)!;
      const provider: Provider = { format: p.format, baseUrl: url.value.trim(), model: model.value.trim(), effort: (effort.value || null) as Provider["effort"] };
      const next: Settings = {
        ...s,
        provider,
        maxToolCalls: Number(tools.value) || s.maxToolCalls,
        maxUsd: Number.isFinite(Number(usd.value)) ? Number(usd.value) : s.maxUsd,
        maxOutputTokens: Number(out.value) || s.maxOutputTokens,
      };
      try {
        this.view = await this.deps.api.set(next);
        this.renderMeta();
        await this.renderSetup(true);
      } catch (e) {
        const err = asCmdError(e);
        status.textContent = worded("assistant.setupError", err.code, err.message, { message: err.message });
      }
    });
    box.append(save, status);

    const keyBox = el("div", "assistant-key");
    box.appendChild(keyBox);

    if (s.consentedHosts.length) {
      box.appendChild(el("div", "tool-panel-title", t("assistant.consent.listTitle")));
      for (const h of s.consentedHosts) {
        const r = el("div", "assistant-host");
        r.append(el("span", "", h), button("agent-btn", t("assistant.consent.forget"), async () => {
          this.view = await this.deps.api.consent(h, false);
          void this.renderSetup();
        }));
        box.appendChild(r);
      }
    }
    if (s.provider?.model) {
      box.appendChild(button(["agent-btn", "assistant-to-chat"], t("assistant.setup.done"), () => this.setMode("chat")));
    }
    // last: asking the key store may wait on a keychain; the form is all there first
    await this.renderKey(keyBox);
  }

  private async renderKey(box: HTMLElement, problem?: CmdError): Promise<void> {
    box.innerHTML = "";
    const v = this.view;
    if (!v?.settings.provider) return;
    box.appendChild(el("div", "tool-panel-title", t("assistant.key.title", { host: v.host ?? "" })));
    if (!problem) {
      try {
        this.key = await this.deps.api.keyStatus();
      } catch (e) {
        problem = asCmdError(e);
      }
    }
    if (problem?.code === "noKeychain" && !v.settings.keyFile) {
      // no keychain answered: the file is offered, with what it means
      const warn = el("div", "tool-panel-warn", t("assistant.key.noKeychain"));
      box.append(warn, button(["agent-btn", "assistant-key-file"], t("assistant.key.useFile"), async () => {
        this.view = await this.deps.api.keyStorage(true);
        await this.renderKey(box);
      }));
      return;
    }
    if (problem) box.appendChild(el("div", "tool-panel-warn", worded("assistant.keyError", problem.code, problem.message, { message: problem.message })));
    const state = this.key?.stored
      ? t(this.key.storage === "file" ? "assistant.key.storedFile" : "assistant.key.storedKeychain")
      : v.local ? t("assistant.key.optional") : t("assistant.key.none");
    box.appendChild(el("div", ["tool-panel-hint", "assistant-key-state"], state));
    const field = el("input", "assistant-key-input") as HTMLInputElement;
    field.type = "password";
    field.setAttribute("autocomplete", "off");
    field.setAttribute("aria-label", t("assistant.key.label"));
    const save = button(["agent-btn", "assistant-key-save"], t("assistant.key.save"), async () => {
      const k = field.value;
      field.value = ""; // never kept in the webview
      try {
        this.key = await this.deps.api.keySet(k);
        await this.renderKey(box);
      } catch (e) {
        await this.renderKey(box, asCmdError(e));
      }
    });
    box.append(field, save);
    if (this.key?.stored) {
      box.appendChild(button(["agent-btn", "assistant-key-clear"], t("assistant.key.clear"), async () => {
        try {
          this.key = await this.deps.api.keyClear();
        } catch (e) {
          await this.renderKey(box, asCmdError(e));
          return;
        }
        await this.renderKey(box);
      }));
    }
    if (v.settings.keyFile) box.appendChild(el("div", "tool-panel-warn", t("assistant.key.fileWarning")));
  }

  private row(label: string, field: HTMLElement): HTMLElement {
    const r = el("label", "assistant-row");
    r.append(el("span", "assistant-row-label", label), field);
    return r;
  }

  private numberField(value: string): HTMLInputElement {
    const f = el("input", "assistant-num") as HTMLInputElement;
    f.value = value;
    f.setAttribute("inputmode", "decimal");
    return f;
  }

  // --- chat -------------------------------------------------------------------

  private say(cls: string, text: string): HTMLElement {
    const line = el("div", `assistant-line ${cls}`, text);
    (this.turn?.el ?? this.log).appendChild(line);
    this.scroll();
    return line;
  }

  /** Keep the newest line in view: the body is what scrolls. */
  private scroll(): void {
    (this.body as { scrollTop: number }).scrollTop = (this.body as { scrollHeight?: number }).scrollHeight ?? 0;
  }

  private setBusy(on: boolean): void {
    this.busy = on;
    this.sendBtn.textContent = on ? t("assistant.stop") : t("assistant.send");
    this.sendBtn.className = on ? "agent-btn assistant-send assistant-stop" : "agent-btn agent-allow assistant-send";
    // never undo a turn while one is running: its steps would shift under it
    for (const tr of this.turns) if (tr.undoBtn && !tr.undone) tr.undoBtn.disabled = on;
  }

  private async newConversation(): Promise<void> {
    if (this.busy) await this.stop();
    try {
      this.conversationId = await this.deps.api.newConversation();
    } catch (e) {
      this.say("assistant-error", t("assistant.error.internal", { message: asCmdError(e).message }));
      return;
    }
    this.deps.endSession?.();
    this.log.innerHTML = "";
    this.cards.clear();
    this.turns = [];
    this.turn = null;
    this.spent = 0;
    this.costKnown = true;
    this.renderMeta();
    this.setMode("chat");
  }

  /** Send what is in the box, or (with `carryOn`) continue without new words. */
  async send(carryOn = false): Promise<void> {
    if (this.busy) return;
    const text = carryOn ? null : this.input.value.trim();
    if (!carryOn && !text) return;
    await this.refresh();
    const v = this.view;
    if (!v?.settings.enabled) {
      this.say("assistant-error", t("assistant.error.disabled"));
      return;
    }
    if (v.agentDisabled) {
      this.say("assistant-error", t("assistant.agentDisabled"));
      return;
    }
    if (this.needsSetup()) {
      this.setMode("setup");
      return;
    }
    if (!v.consented) {
      this.consentCard(carryOn);
      return;
    }
    this.setMode("chat");
    if (!this.conversationId) {
      try {
        this.conversationId = await this.deps.api.newConversation();
      } catch (e) {
        this.say("assistant-error", t("assistant.error.internal", { message: asCmdError(e).message }));
        return;
      }
    }
    if (text) {
      const u = el("div", "assistant-user", text);
      this.log.appendChild(u);
      this.input.value = "";
    }
    const turn: Turn = { el: el("div", "assistant-turn"), text: null, rows: new Map(), marker: this.deps.store.peekUndo(), wait: null };
    this.log.appendChild(turn.el);
    this.turn = turn;
    this.turns.push(turn);
    this.waiting(true);
    this.setBusy(true);
    try {
      await this.deps.api.send(this.conversationId, text, this.deps.store.generation);
    } catch (e) {
      this.setBusy(false);
      this.waiting(false);
      const err = asCmdError(e);
      if (err.code === "consentNeeded") this.consentCard(carryOn);
      else if (err.code === "noKey" || err.code === "noKeychain") {
        this.say("assistant-error", worded("assistant.error", err.code, err.message, { message: err.message }));
        this.setMode("setup");
      } else this.say("assistant-error", worded("assistant.error", err.code, t("assistant.error.generic", { message: err.message }), { message: err.message }));
      if (text) this.input.value = text;
    }
  }

  async stop(): Promise<void> {
    // the assistant's open approvals are answered Deny first: a Stop is not
    // consent to anything it was waiting on
    for (const p of this.deps.approvals.pending()) {
      if (p.client === ASSISTANT_CLIENT) await this.deps.approvals.decide(p.id, "deny");
    }
    try {
      await this.deps.api.cancel();
    } catch {
      // nothing running
    }
  }

  private waiting(on: boolean): void {
    const turn = this.turn;
    if (!turn) return;
    if (on && !turn.wait) {
      turn.wait = el("div", "assistant-wait", t("assistant.waiting"));
      turn.el.appendChild(turn.wait);
    } else if (!on && turn.wait) {
      turn.wait.remove();
      turn.wait = null;
    }
  }

  /** What leaves the machine, asked once per host before the first request. */
  private consentCard(carryOn: boolean): void {
    const v = this.view;
    if (!v?.host) return;
    const host = v.host;
    const card = el("div", ["agent-chip", "agent-approval", "assistant-consent"]);
    card.setAttribute("role", "group");
    card.append(
      el("div", "agent-approval-title", t(v.local ? "assistant.consent.titleLocal" : "assistant.consent.title", { host })),
      el("div", "assistant-consent-what", t("assistant.consent.what")),
      el("div", "assistant-consent-not", t("assistant.consent.not")),
    );
    if (v.local) card.appendChild(el("div", "assistant-consent-local", t("assistant.consent.local")));
    const actions = el("div", "agent-approval-actions");
    actions.append(
      button(["agent-btn", "agent-allow", "assistant-consent-allow"], t("assistant.consent.allow", { host }), async () => {
        // one native dialog at a time
        const allowBtn = actions.children[0] as HTMLButtonElement;
        if (allowBtn.disabled) return;
        allowBtn.disabled = true;
        try {
          // Rust asks again in a native dialog naming the host: the webview's
          // word alone grants nothing
          this.view = await this.deps.api.consent(host, true, {
            title: t("assistant.consent.dialogTitle"),
            body: `${t("assistant.consent.what")}\n${t("assistant.consent.not")}`,
            allow: t("assistant.consent.allow", { host }),
            cancel: t("assistant.consent.notNow"),
          });
        } catch (e) {
          allowBtn.disabled = false;
          this.say("assistant-error", t("assistant.error.generic", { message: asCmdError(e).message }));
          return;
        }
        allowBtn.disabled = false;
        if (!this.view.consented) return; // declined in the dialog: the card stays
        card.remove();
        void this.send(carryOn);
      }),
      button(["agent-btn", "assistant-consent-no"], t("assistant.consent.notNow"), () => card.remove()),
    );
    card.appendChild(actions);
    this.log.appendChild(card);
    this.scroll();
  }

  /** One event of the turn. Events of another conversation are not ours. */
  onEvent(e: AssistantEvent): void {
    if (e.conversationId !== this.conversationId) return;
    const turn = this.turn;
    if (!turn) return;
    switch (e.kind) {
      case "request":
        this.waiting(true);
        break;
      case "text": {
        this.waiting(false);
        if (!turn.text) {
          turn.text = { el: el("div", "assistant-reply"), raw: "" };
          turn.el.appendChild(turn.text.el);
        }
        turn.text.raw += e.delta;
        turn.text.el.innerHTML = "";
        renderMarkdown(turn.text.raw, turn.text.el);
        this.scroll();
        break;
      }
      case "toolStart": {
        this.waiting(false);
        turn.text = null;
        const row = el("div", "assistant-tool");
        row.append(el("span", "assistant-tool-what", toolWords(e.name, e.label)), el("span", "assistant-tool-state", "…"));
        turn.rows.set(e.callId, row);
        turn.el.appendChild(row);
        this.scroll();
        break;
      }
      case "toolEnd": {
        const row = turn.rows.get(e.callId);
        const state = row?.children[1] as HTMLElement | undefined;
        if (state) {
          state.textContent = e.ok ? t("assistant.tool.ok") : worded("assistant.code", e.code, e.code ?? t("assistant.tool.failed"));
          state.className = `assistant-tool-state ${e.ok ? "ok" : "failed"}`;
        }
        break;
      }
      case "approval":
        this.approvalCard(e.approvalId);
        break;
      case "approvalCancel":
        void this.deps.approvals.decide(e.approvalId, "deny");
        break;
      case "usage":
        this.spent = e.spentUsd;
        this.costKnown = e.costKnown;
        this.renderMeta();
        break;
      case "retrying":
        this.say("assistant-note", t("assistant.retrying", { seconds: Math.max(1, Math.round(e.afterMs / 1000)) }));
        break;
      case "error":
        this.waiting(false);
        this.say("assistant-error", worded("assistant.error", e.code, t("assistant.error.generic", { message: e.message }), { message: e.message }));
        break;
      case "done":
        this.waiting(false);
        this.setBusy(false);
        this.finish(turn, e.stop, e.category, e.detail);
        break;
    }
  }

  private finish(turn: Turn, stop: string, category: string | null, detail: string | null): void {
    turn.text = null;
    const carryOn = (label: string) => button(["agent-btn", "assistant-continue"], label, () => void this.send(true));
    switch (stop) {
      case "end":
        break;
      case "cancelled":
        this.say("assistant-note", t("assistant.done.cancelled"));
        break;
      case "maxTokens":
        this.say("assistant-note", t("assistant.done.maxTokens")).appendChild(carryOn(t("assistant.continue")));
        break;
      case "requestCap":
        this.say("assistant-note", t("assistant.done.requestCap", { count: detail ?? "" })).appendChild(carryOn(t("assistant.continue")));
        break;
      case "toolCap":
        this.say("assistant-note", t("assistant.done.toolCap", { count: detail ?? "" })).appendChild(carryOn(t("assistant.continue")));
        break;
      case "spendCap": {
        const s = this.view?.settings;
        const raised = Math.max(1, Math.ceil((s?.maxUsd ?? 2) * 2));
        const line = this.say("assistant-note", t("assistant.done.spendCap", { cost: detail ?? "", cap: (s?.maxUsd ?? 0).toFixed(2) }));
        line.appendChild(button(["agent-btn", "assistant-raise"], t("assistant.raiseCap", { cap: raised.toFixed(2) }), async () => {
          if (!s) return;
          try {
            this.view = await this.deps.api.set({ ...s, maxUsd: raised });
          } catch (e) {
            this.say("assistant-error", t("assistant.error.generic", { message: asCmdError(e).message }));
            return;
          }
          void this.send(true);
        }));
        break;
      }
      case "refusal":
        this.say("assistant-note", category ? t("assistant.done.refusalWhy", { category }) : t("assistant.done.refusal"));
        break;
      case "error":
        this.say("assistant-note", t("assistant.done.error")).appendChild(carryOn(t("assistant.retry")));
        break;
      default:
        this.say("assistant-note", t("assistant.done.other", { reason: detail ?? stop }));
    }
    const steps = this.turnSteps(turn);
    if (steps) {
      turn.end = { top: this.deps.store.peekUndo(), steps };
      const b = button(["agent-btn", "assistant-undo-turn"], t("assistant.undoTurn", { count: steps }), () => void this.undoTurn(turn, b));
      turn.undoBtn = b;
      turn.el.appendChild(b);
    }
    this.scroll();
  }

  /** Whether the stack still ends exactly where the turn left it: its own
   *  steps on top, nothing after them (no later turn, no edit of the user's). */
  private turnOnTop(turn: Turn): boolean {
    const end = turn.end;
    if (!end) return false;
    const hist = this.deps.store.undoHistory(end.steps + 1);
    if (hist[0] !== end.top || hist.length < end.steps) return false;
    const below = hist[end.steps] ?? null;
    return below === turn.marker && hist.slice(0, end.steps).every((m) => m.actor === ACTOR);
  }

  /** How many undo steps the turn left on top of the stack, all the
   *  assistant's; 0 when it changed nothing, null when that is no longer the
   *  top of the stack (the user edited, or undid, since). */
  turnSteps(turn: Turn): number | null {
    const hist = this.deps.store.undoHistory(500);
    const at = turn.marker === null ? hist.length : hist.indexOf(turn.marker);
    if (at < 0) return null;
    const mine = hist.slice(0, at);
    if (!mine.length) return 0;
    return mine.every((m) => m.actor === ACTOR) ? mine.length : null;
  }

  private async undoTurn(turn: Turn, b: HTMLButtonElement): Promise<void> {
    const steps = turn.end?.steps ?? 0;
    if (this.busy || !steps || !this.turnOnTop(turn)) {
      // not disabled: undoing the later turns can put this one on top again
      b.title = t("assistant.undoTurnGone");
      this.say("assistant-note", t("assistant.undoTurnGone"));
      return;
    }
    for (let i = 0; i < steps; i++) this.deps.store.undo();
    turn.undone = true;
    b.disabled = true;
    b.textContent = t("assistant.undoneTurn");
    try {
      await this.deps.api.noteUndone();
    } catch {
      // the next turn's generation notice still tells the model the document moved
    }
  }

  // --- approvals inline ---------------------------------------------------------

  private approvalCard(id: string): void {
    const p = this.deps.approvals.pending().find((x) => x.id === id);
    if (!p || this.cards.has(id)) return;
    const card = buildApprovalCard(p, (d) => {
      const c = this.cards.get(id);
      if (c) c.answered = d;
      void this.deps.approvals.decide(id, d);
    });
    this.cards.set(id, { card, answered: null });
    // after the tool row that is waiting on it: the turn's latest row
    (this.turn?.el ?? this.log).appendChild(card);
    this.scroll();
  }

  /** An approval answered, lapsed or stopped elsewhere: its card says so. */
  private refreshCards(): void {
    const pending = new Set(this.deps.approvals.pending().map((p) => p.id));
    for (const [id, c] of this.cards) {
      if (pending.has(id) || c.card.dataset.closed) continue;
      c.card.dataset.closed = "1";
      c.card.innerHTML = "";
      const words = c.answered === "deny" ? t("assistant.approval.denied")
        : c.answered ? t("assistant.approval.allowed")
        : t("assistant.approval.lapsed");
      c.card.appendChild(el("div", "assistant-approval-done", words));
    }
  }
}

/** An approval as a card: the same object, and the same words, as the MCP chip
 *  (ui/agentChips.ts). Lines are document content: text, never markup. */
export function buildApprovalCard(p: PendingApproval, decide: (d: Decision) => void): HTMLElement {
  const card = el("div", ["agent-chip", "agent-approval", "assistant-approval"]);
  card.setAttribute("role", "group");
  card.setAttribute("aria-label", t("agent.approval.group", { client: p.client }));
  card.dataset.approval = p.id;
  const title = el("div", "agent-approval-title", t("agent.approval.title", { client: p.client }));
  const list = el("ul", "agent-approval-lines");
  for (const line of p.lines) list.appendChild(el("li", "", line));
  const actions = el("div", "agent-approval-actions");
  const buttons: HTMLButtonElement[] = [];
  const add = (cls: string, label: string, d: Decision, hint?: string) => {
    const b = button(`agent-btn ${cls}`, label, () => {
      for (const x of buttons) x.disabled = true;
      title.textContent = t("agent.approval.running");
      decide(d);
    });
    if (hint) b.title = hint;
    buttons.push(b);
    actions.appendChild(b);
  };
  add("agent-allow", t("agent.approval.allow"), "allow");
  if (p.kind === "edit" || p.kind === "undo") {
    add("agent-allow-session", t("agent.approval.allowSession"), "session", t("agent.approval.allowSessionHint", { client: p.client }));
  }
  add("agent-deny", t("agent.approval.deny"), "deny");
  card.addEventListener("keydown", (e) => {
    if ((e as KeyboardEvent).key !== "Escape") return;
    (e as KeyboardEvent).stopPropagation();
    decide("deny");
  });
  card.append(title, list, actions);
  return card;
}

/** A tool call in words: what it does, and the label a doc_apply carries. */
export function toolWords(name: string, label: string | null): string {
  const key = `assistant.tool.${name}`;
  if (name === "doc_apply") return label ? t("assistant.tool.applyLabel", { label }) : t("assistant.tool.doc_apply");
  return hasKey(key) ? t(key) : name;
}
