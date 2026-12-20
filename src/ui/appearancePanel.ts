// Appearance panel (right-click a body ▸ Appearance…): pick a material preset,
// any colour and a roughness for the selected bodies. Each pick is ONE undo
// step (store.setBodyAppearance) and never a rebuild. Looks only: the print
// colour (right-click ▸ Print color) is what printing and 3MF export use.
//
// A colour or roughness slider commits on release ("change"), not on every
// "input" event: each commit is an undo step, and a drag must not leave fifty.

import type { DocumentStore } from "../document/store";
import { APPEARANCE_PRESETS, appearancePreset, resolveAppearance, type AppearancePreset, type BodyAppearance } from "../appearance/presets";
import { FloatingPanel } from "./panels";
import { esc } from "./escape";
import { t } from "../i18n";

const panel = new FloatingPanel();

/** the preset a colour or roughness pick lands on for a body that has none:
 *  the default look, so nothing else about the body changes */
const BASE_PRESET = "plastic-satin";

function chipStyle(p: AppearancePreset): string {
  return `--chip:${p.color}${p.grain ? `;--chip-grain:${p.grain}` : ""}`;
}

export interface AppearancePanelDeps {
  store: DocumentStore;
  /** the bodies the panel acts on (the selection, or the right-clicked body) */
  bodyIds: string[];
  /** a body's display name, for the title of a one-body panel */
  bodyName: (id: string) => string;
}

export function openAppearancePanel(deps: AppearancePanelDeps): void {
  const { store, bodyIds } = deps;
  if (!bodyIds.length) return;
  const title = bodyIds.length === 1
    ? t("appearance.titleOne", { name: deps.bodyName(bodyIds[0]!) })
    : t("appearance.titleMany", { count: bodyIds.length });
  const presets = APPEARANCE_PRESETS.map(
    (p) =>
      `<button type="button" class="appearance-preset" data-id="${esc(p.id)}" data-kind="${p.kind}" title="${esc(t(`appearance.preset.${p.label}`))}">` +
      `<span class="appearance-chip" style="${esc(chipStyle(p))}"></span>` +
      `<span class="appearance-name">${esc(t(`appearance.preset.${p.label}`))}</span></button>`,
  ).join("");
  const html =
    `<div class="measure-title">${esc(title)}</div>` +
    `<div class="appearance-grid">${presets}</div>` +
    `<label class="appearance-row"><span>${esc(t("appearance.color"))}</span><input type="color" class="appearance-color"></label>` +
    `<label class="appearance-row"><span>${esc(t("appearance.roughness"))}</span>` +
    `<input type="range" class="appearance-rough" min="0" max="1" step="0.05"></label>` +
    `<div class="appearance-actions"><button type="button" class="tool-chip appearance-clear">${esc(t("appearance.clear"))}</button>` +
    `<button type="button" class="tool-chip appearance-close">${esc(t("common.close"))}</button></div>` +
    `<div class="measure-hint">${esc(t("appearance.hint"))}</div>`;

  let off: (() => void) | null = null;
  const root = panel.open(html, { closeOnEsc: true, onClose: () => off?.() });
  root.classList.add("appearance-panel");
  const color = root.querySelector(".appearance-color") as HTMLInputElement;
  const rough = root.querySelector(".appearance-rough") as HTMLInputElement;
  const clear = root.querySelector(".appearance-clear") as HTMLButtonElement;

  /** the first body's appearance stands for the panel's state */
  const current = (): BodyAppearance | undefined => store.bodyAppearance(bodyIds[0]!);
  const sync = () => {
    const a = current();
    const look = a ? resolveAppearance(a) : appearancePreset(BASE_PRESET)!;
    for (const b of root.querySelectorAll<HTMLButtonElement>(".appearance-preset")) {
      b.classList.toggle("on", !!a && b.dataset.id === a.preset);
    }
    if (look) {
      color.value = look.color;
      rough.value = String(look.roughness);
    }
    clear.disabled = bodyIds.every((id) => !store.bodyAppearance(id));
  };

  for (const b of root.querySelectorAll<HTMLButtonElement>(".appearance-preset")) {
    // a new preset brings its own colour and roughness: brass is brass-coloured
    b.addEventListener("click", () => store.setBodyAppearance(bodyIds, { preset: b.dataset.id! }));
  }
  color.addEventListener("change", () => {
    const a = current();
    store.setBodyAppearance(bodyIds, { ...(a ?? { preset: BASE_PRESET }), color: color.value.toLowerCase() });
  });
  rough.addEventListener("change", () => {
    const a = current();
    store.setBodyAppearance(bodyIds, { ...(a ?? { preset: BASE_PRESET }), roughness: Number(rough.value) });
  });
  clear.addEventListener("click", () => store.setBodyAppearance(bodyIds, null));
  (root.querySelector(".appearance-close") as HTMLButtonElement).addEventListener("click", () => panel.close());

  // an undo or redo while the panel is open moves what it shows with it
  off = store.onDocChange(() => sync());
  sync();
}

export function closeAppearancePanel(): void {
  panel.close();
}
