// The command palette, on S (rebindable, GH #77) and Cmd/Ctrl-K: fuzzy-search
// every command and run it. The discoverability safety net, so nothing is lost
// when the ribbon collapses tools into overflow, and shortcut-less / right-click-
// only commands become findable by name.

import { allCommands, type Command } from "./commands";
import { esc } from "./escape";
import { setText, t } from "../i18n";

export class CommandPalette {
  private backdrop: HTMLDivElement | null = null;
  private input!: HTMLInputElement;
  private list!: HTMLDivElement;
  private items: { cmd: Command; el: HTMLDivElement }[] = [];
  private active = 0;
  private context: "model" | "sketch" = "model";

  constructor(private run: (id: string) => void) {}

  get isOpen() {
    return !!this.backdrop;
  }

  toggle(context: "model" | "sketch") {
    if (this.backdrop) this.close();
    else this.open(context);
  }

  /** `at` (client px, the pointer) floats a compact card there, the way S opens
   *  it; without it the card sits centred near the top, the Ctrl+K way. */
  open(context: "model" | "sketch", at?: { x: number; y: number }) {
    if (this.backdrop) return;
    this.context = context;
    const backdrop = document.createElement("div");
    backdrop.className = at ? "cmdk-backdrop cmdk-at-pointer" : "cmdk-backdrop";
    const card = document.createElement("div");
    card.className = "cmdk-card";
    this.input = document.createElement("input");
    this.input.className = "cmdk-input";
    this.input.placeholder = t("palette.searchPlaceholder");
    this.input.spellcheck = false;
    this.list = document.createElement("div");
    this.list.className = "cmdk-list";
    card.append(this.input, this.list);
    backdrop.appendChild(card);
    document.body.appendChild(backdrop);
    this.backdrop = backdrop;

    backdrop.addEventListener("pointerdown", (e) => {
      if (e.target === backdrop) this.close();
    });
    this.input.addEventListener("input", () => this.refresh());
    this.input.addEventListener("keydown", (e) => this.onKey(e));
    this.refresh();
    if (at) placeAtPointer(card, at);
    this.input.focus();
  }

  close() {
    this.backdrop?.remove();
    this.backdrop = null;
    this.items = [];
  }

  private candidates(): Command[] {
    return allCommands().filter((c) => c.context === "global" || c.context === this.context);
  }

  private refresh() {
    const q = this.input.value.trim().toLowerCase();
    const scored = this.candidates()
      .map((c) => ({ c, s: score(q, c.label.toLowerCase()) }))
      .filter((x) => q === "" || x.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 40);
    this.list.innerHTML = "";
    this.items = [];
    this.active = 0;
    scored.forEach(({ c }, i) => {
      const el = document.createElement("div");
      el.className = "cmdk-item" + (i === 0 ? " active" : "");
      el.innerHTML =
        `<span class="cmdk-label">${esc(c.label)}</span>` +
        `<span class="cmdk-group">${esc(c.group)}</span>` +
        (c.key ? `<span class="cmdk-key">${esc(c.key)}</span>` : "");
      el.addEventListener("pointermove", () => this.setActive(i));
      el.addEventListener("click", () => this.runIndex(i));
      this.list.appendChild(el);
      this.items.push({ cmd: c, el });
    });
    if (!this.items.length) {
      const empty = document.createElement("div");
      empty.className = "cmdk-empty";
      setText(empty, "palette.noMatch");
      this.list.appendChild(empty);
    }
  }

  private setActive(i: number) {
    if (i < 0 || i >= this.items.length) return;
    this.items[this.active]?.el.classList.remove("active");
    this.active = i;
    const item = this.items[i];
    if (!item) return;
    const el = item.el;
    el.classList.add("active");
    el.scrollIntoView({ block: "nearest" });
  }

  private runIndex(i: number) {
    const item = this.items[i];
    if (!item) return;
    this.close();
    this.run(item.cmd.id);
  }

  private onKey(e: KeyboardEvent) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      this.setActive(Math.min(this.active + 1, this.items.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      this.setActive(Math.max(this.active - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      this.runIndex(this.active);
    } else if (e.key === "Escape") {
      e.preventDefault();
      this.close();
    }
  }
}

/** Put the card's input just under and right of the pointer, kept on screen.
 *  Measured with the full list in it, the tallest it gets: typing only filters,
 *  so the card shrinks toward its top edge and never runs off the bottom. */
function placeAtPointer(card: HTMLElement, at: { x: number; y: number }) {
  const M = 8;
  // offsetWidth/Height, not the bounding rect: the card opens with a scale-in
  // animation, and a rect read mid-animation is a few percent short, which put
  // the far edge past the window.
  const w = card.offsetWidth;
  const h = card.offsetHeight;
  const left = Math.max(M, Math.min(at.x - 16, window.innerWidth - w - M));
  const top = Math.max(M, Math.min(at.y + 12, window.innerHeight - h - M));
  card.style.left = `${Math.round(left)}px`;
  card.style.top = `${Math.round(top)}px`;
}

// subsequence fuzzy score: every query char must appear in order; contiguous runs
// and start-of-string matches score higher; mild preference for short labels.
function score(q: string, text: string): number {
  if (!q) return 1;
  let ti = 0;
  let s = 0;
  let streak = 0;
  for (const ch of q) {
    const idx = text.indexOf(ch, ti);
    if (idx === -1) return 0;
    s += idx === ti ? 2 + streak : 1;
    streak = idx === ti ? streak + 1 : 0;
    if (idx === 0) s += 3;
    ti = idx + 1;
  }
  return s + Math.max(0, 10 - text.length) * 0.1;
}
