// A tiny modal chooser: title + a row of buttons, returns the picked value (or
// null on Esc / backdrop click). Used for small one-shot decisions like the
// Split keep-mode or the Combine boolean operation, where a full dialog/tool
// would be overkill. Resolves once; cleans up its own DOM + listeners.

import { esc } from "./escape";
import { t } from "../i18n";
import { isEditableTarget, isImeComposing } from "./focus";

export interface ChoiceOption<T extends string> {
  value: T;
  label: string;
  hint?: string;
}

// Module-level modal-open counter: true for the lifetime of any open choose()/
// chooseMulti(). main.ts ORs this into toolBusy() so a global shortcut (e.g.
// "e" -> Extrude) can't fire underneath an awaiting modal (Mirror, Split,
// Combine, Revolve, Sweep, Primitive, Pattern, Section axis-pick, ...).
let openModals = 0;
/** What each open modal is, innermost last, so an agent told to wait can be
 *  told for what ("the welcome screen"): the title a choose() shows, or the
 *  name a modal built elsewhere gave pushModal. Kept beside the counter, which
 *  stays the one thing anything decides on. */
const modalNames: string[] = [];
export function isChoiceOpen(): boolean {
  return openModals > 0;
}

/** The innermost open modal's name, or null when none is open. */
export function openModalName(): string | null {
  return openModals > 0 ? (modalNames[modalNames.length - 1] ?? null) : null;
}

/** For modals built outside this module (welcome screen, sign-in, publish form):
 *  count them in the same gate so global shortcuts stay blocked underneath.
 *  `name` says what it is, for an agent that has to wait for it. */
export function pushModal(name = ""): void {
  openModals++;
  modalNames.push(name);
}
export function popModal(): void {
  openModals = Math.max(0, openModals - 1);
  modalNames.pop();
}

/** Keys a modal leaves to the browser: they move focus, press the focused
 *  button or scroll a long list. */
const MODAL_NAV_KEYS = new Set([
  "Tab", "Enter", " ", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End",
]);

/** ...and, with Ctrl or Cmd, the ones that edit the text of a field in it. */
const FIELD_EDIT_KEYS = new Set(["v", "x", "z", "y", "backspace", "delete"]);

type KeyListener = (e: KeyboardEvent) => void;
/** The modals that hold the keyboard, innermost last; `level` is how many were
 *  open with it, so a modal counted in later (Settings) is known to be on top. */
const keyOwners: { level: number; listener: KeyListener }[] = [];

// One listener for all of them, added when this module loads: window listeners
// run in the order they were added, and an open sketch or tool has a capture
// listener of its own. A dialog that added its own on opening came after it, so
// Delete, L or Enter acted on the sketch under the dialog first.
function giveKeyToModal(e: KeyboardEvent) {
  const top = keyOwners[keyOwners.length - 1];
  if (!top || openModals > top.level) return;
  if (isImeComposing(e)) return; // Escape cancels a conversion, Enter confirms one
  // main.ts keeps F5 from reloading the webview, in a listener this one precedes
  if (/^F\d+$/.test(e.key)) e.preventDefault();
  top.listener(e);
  e.stopImmediatePropagation();
}
let listeningOn: unknown = null;
/** Called again by takeKeys for a test that installs its window after the import. */
function listenForModals() {
  if (typeof window === "undefined" || listeningOn === window || !window.addEventListener) return;
  listeningOn = window;
  window.addEventListener("keydown", giveKeyToModal, true);
}
listenForModals();

/** Give the modal just counted in every key, ahead of all other listeners,
 *  until the returned function is called. Calling that twice is safe. */
function takeKeys(listener: KeyListener): () => void {
  listenForModals();
  const owner = { level: openModals, listener };
  keyOwners.push(owner);
  return () => {
    const at = keyOwners.indexOf(owner);
    if (at >= 0) keyOwners.splice(at, 1);
  };
}

/** Tab goes round inside the modal, not out to the controls behind it, where
 *  Enter or Space would press them. Every step is taken here: WebKit on macOS
 *  skips buttons, so the browser would leave from the last text field. */
function tabWithin(root: Element, e: KeyboardEvent) {
  // i18n-ignore a selector
  const stops = [...root.querySelectorAll<HTMLElement>("button, input, select, textarea, summary, a[href], [tabindex]")]
    .filter((el) => el.tabIndex >= 0 && !(el as HTMLButtonElement).disabled && el.getClientRects().length > 0);
  e.preventDefault();
  const at = stops.indexOf(document.activeElement as HTMLElement);
  const next = e.shiftKey ? (at <= 0 ? stops.length - 1 : at - 1) : (at + 1) % stops.length;
  stops[next]?.focus();
}

/** Count a modal in (pushModal) and give it the keyboard until the returned
 *  function is called, which is safe to call twice. `root` is what Tab stays
 *  inside. `onKey` returns true for a key it used. Every other key is kept from
 *  the app, so Delete or a tool key cannot act on the model underneath; what the
 *  browser does with it is left alone only for moving around, copying text, and
 *  a field inside the modal. */
export function ownKeyboard(name: string, root: Element, onKey: (e: KeyboardEvent) => boolean): () => void {
  pushModal(name);
  const drop = takeKeys((e) => {
    if (onKey(e)) return e.preventDefault();
    const ctrl = e.ctrlKey || e.metaKey;
    if (e.key === "Tab" && !ctrl) return tabWithin(root, e);
    if (MODAL_NAV_KEYS.has(e.key)) return;
    const k = e.key.toLowerCase();
    // Ctrl+Insert is the other Copy
    const copies = ctrl && (k === "a" || k === "c" || k === "insert");
    // Ctrl+Alt is AltGr on Windows: it types @ or { on many layouts
    const edits = isEditableTarget(e.target) && (!ctrl || e.altKey || FIELD_EDIT_KEYS.has(k));
    if (!copies && !edits) e.preventDefault();
  });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    drop();
    popModal();
  };
}

export function choose<T extends string>(
  title: string,
  options: ChoiceOption<T>[],
): Promise<T | null> {
  return new Promise((resolve) => {
    pushModal(title);
    const backdrop = document.createElement("div");
    backdrop.className = "choice-backdrop";

    const card = document.createElement("div");
    card.className = "choice-card";
    const h = document.createElement("div");
    h.className = "choice-title";
    h.textContent = title;
    card.appendChild(h);

    const row = document.createElement("div");
    row.className = "choice-row";
    for (const opt of options) {
      const b = document.createElement("button");
      b.className = "choice-btn";
      b.innerHTML = `<span>${esc(opt.label)}</span>${opt.hint ? `<small>${esc(opt.hint)}</small>` : ""}`;
      b.addEventListener("click", () => done(opt.value));
      row.appendChild(b);
    }
    card.appendChild(row);
    backdrop.appendChild(card);
    document.body.appendChild(backdrop);

    // Keyboard-first: the FIRST option is the caller's default (callers pre-sort
    // it there), so focus it — Enter then commits the default without a mouse.
    // This modal used to be click-only with a silently-cancelling backdrop; a
    // user pressing Enter (dead) and then clicking (backdrop = cancel) got
    // "nothing happened" with no feedback.
    const buttons = [...row.querySelectorAll<HTMLButtonElement>("button")];
    buttons[0]?.focus();

    const onKey = (e: KeyboardEvent) => {
      // This sees every key first and preventDefaults everything it does not
      // recognise, so it would eat an IME conversion outright — Escape
      // cancels one, Enter confirms it. Nothing in this modal takes free text
      // today; the guard is what keeps that still true if one gains a field.
      if (isImeComposing(e)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        done(null);
        return;
      }
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        e.preventDefault();
        const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const n = buttons.length;
        const j = i < 0 ? 0 : (i + (e.key === "ArrowRight" ? 1 : n - 1)) % n;
        buttons[j]?.focus();
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopImmediatePropagation();
        const el = document.activeElement as HTMLButtonElement | null;
        (el && buttons.includes(el) ? el : buttons[0])?.click();
        return;
      }
      // this modal owns the keyboard while open: swallow everything else so a
      // global shortcut (e.g. "e" -> Extrude) can't fire underneath it.
      e.preventDefault();
      e.stopPropagation();
    };
    backdrop.addEventListener("pointerdown", (e) => {
      if (e.target === backdrop) done(null);
    });
    const dropKeys = takeKeys(onKey);

    function done(value: T | null) {
      dropKeys();
      popModal();
      backdrop.remove();
      resolve(value);
    }
  });
}

/** A multi-select variant of `choose`: a checkbox list + Combine/Cancel buttons.
 *  Returns the checked values (>= `min`), or null on cancel/Esc. Used where the
 *  data model takes several items (e.g. Combine's tool bodies). */
export function chooseMulti<T extends string>(
  title: string,
  options: ChoiceOption<T>[],
  opts: { min?: number; confirmLabel?: string } = {},
): Promise<T[] | null> {
  const min = opts.min ?? 1;
  return new Promise((resolve) => {
    pushModal(title);
    const backdrop = document.createElement("div");
    backdrop.className = "choice-backdrop";
    const card = document.createElement("div");
    card.className = "choice-card";
    card.innerHTML = `<div class="choice-title">${esc(title)}</div>`;

    const list = document.createElement("div");
    list.className = "choice-checklist";
    const checks: HTMLInputElement[] = [];
    for (const opt of options) {
      const label = document.createElement("label");
      label.className = "choice-check";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.value = opt.value;
      checks.push(cb);
      label.appendChild(cb);
          label.insertAdjacentHTML("beforeend", `<span>${esc(opt.label)}</span>${opt.hint ? `<small>${esc(opt.hint)}</small>` : ""}`);
      list.appendChild(label);
    }
    card.appendChild(list);

    const row = document.createElement("div");
    row.className = "choice-row";
    const cancel = document.createElement("button");
    cancel.className = "choice-btn";
    cancel.innerHTML = `<span data-i18n="common.cancel">${esc(t("common.cancel"))}</span>`;
    const ok = document.createElement("button");
    ok.className = "choice-btn choice-primary";
    ok.innerHTML = `<span>${esc(opts.confirmLabel ?? t("common.ok"))}</span>`;
    row.append(cancel, ok);
    card.appendChild(row);
    backdrop.appendChild(card);
    document.body.appendChild(backdrop);

    const selected = () => checks.filter((c) => c.checked).map((c) => c.value as T);
    const sync = () => (ok.disabled = selected().length < min);
    sync();
    for (const c of checks) c.addEventListener("change", sync);

    // Keyboard-first, mirroring choose(): focus the first control so Enter
    // commits without a mouse (Enter = confirm, same as choose()'s default-click).
    checks[0]?.focus();

    const onKey = (e: KeyboardEvent) => {
      // This sees every key first and preventDefaults everything it does not
      // recognise, so it would eat an IME conversion outright — Escape
      // cancels one, Enter confirms it. Nothing in this modal takes free text
      // today; the guard is what keeps that still true if one gains a field.
      if (isImeComposing(e)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        done(null);
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        if (!ok.disabled) ok.click();
        return;
      }
      // this modal owns the keyboard while open: swallow everything else so a
      // global shortcut (e.g. "e" -> Extrude) can't fire underneath it.
      e.preventDefault();
      e.stopPropagation();
    };
    backdrop.addEventListener("pointerdown", (e) => {
      if (e.target === backdrop) done(null);
    });
    const dropKeys = takeKeys(onKey);
    cancel.addEventListener("click", () => done(null));
    ok.addEventListener("click", () => done(selected()));

    function done(value: T[] | null) {
      dropKeys();
      popModal();
      backdrop.remove();
      resolve(value);
    }
  });
}

/** A read-only modal that lists `items` (e.g. the files an export wrote) with a
 *  single dismiss button. Resolves when closed. */
export function listModal(title: string, items: string[]): Promise<void> {
  return new Promise((resolve) => {
    const backdrop = document.createElement("div");
    backdrop.className = "choice-backdrop";
    const card = document.createElement("div");
    card.className = "choice-card";
    const rows = items.map((it) => `<li title="${esc(it)}">${esc(it)}</li>`).join("");
    card.innerHTML =
      `<div class="choice-title">${esc(title)}</div>` +
      `<ul class="choice-list" tabindex="0">${rows}</ul>` +
      `<div class="choice-row"><button class="choice-btn choice-primary"><span data-i18n="common.done">${esc(t("common.done"))}</span></button></div>`;
    backdrop.appendChild(card);
    document.body.appendChild(backdrop);

    const button = card.querySelector("button")!;
    button.focus();
    const release = ownKeyboard(title, card, (e) => {
      if (e.key !== "Escape" && e.key !== "Enter") return false;
      done();
      return true;
    });
    backdrop.addEventListener("pointerdown", (e) => {
      if (e.target === backdrop) done();
    });
    button.addEventListener("click", () => done());

    function done() {
      release();
      backdrop.remove();
      resolve();
    }
  });
}

/** `listModal`'s list with `choose`'s buttons: a read-only list of `items`
 *  (what a decision will do) above the options. Resolves to the picked value,
 *  or null on Esc / backdrop click. The FIRST option has focus, so Enter picks
 *  it: callers put the safe answer first. Used by "Update import from source"
 *  to show every later feature's before/after before anything changes. */
export function chooseAfterList<T extends string>(
  title: string,
  items: string[],
  options: ChoiceOption<T>[],
): Promise<T | null> {
  return new Promise((resolve) => {
    pushModal(title);
    const backdrop = document.createElement("div");
    backdrop.className = "choice-backdrop";
    const card = document.createElement("div");
    card.className = "choice-card";
    const rows = items.map((it) => `<li title="${esc(it)}">${esc(it)}</li>`).join("");
    const buttons = options
      .map((o, i) => `<button class="choice-btn${i === 0 ? " choice-primary" : ""}" data-i="${i}">` +
        `<span>${esc(o.label)}</span>${o.hint ? `<small>${esc(o.hint)}</small>` : ""}</button>`)
      .join("");
    card.innerHTML =
      `<div class="choice-title">${esc(title)}</div>` +
      `<ul class="choice-list" tabindex="0">${rows}</ul>` +
      `<div class="choice-row">${buttons}</div>`;
    backdrop.appendChild(card);
    document.body.appendChild(backdrop);
    const btns = [...card.querySelectorAll<HTMLButtonElement>("button")];
    btns.forEach((b, i) => b.addEventListener("click", () => done(options[i]!.value)));
    btns[0]?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        done(null);
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopImmediatePropagation();
        const el = document.activeElement as HTMLButtonElement | null;
        (el && btns.includes(el) ? el : btns[0])?.click();
        return;
      }
      if (e.key === "Tab") return tabWithin(card, e);
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") return;
      e.preventDefault();
      e.stopPropagation();
    };
    backdrop.addEventListener("pointerdown", (e) => {
      if (e.target === backdrop) done(null);
    });
    const dropKeys = takeKeys(onKey);

    function done(value: T | null) {
      dropKeys();
      popModal();
      backdrop.remove();
      resolve(value);
    }
  });
}
