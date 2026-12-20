// Body appearance: a visual material per body (plastic, metal, glass, wood...)
// plus any colour. Display and render only. It is SEPARATE from the print
// palette (store.palette / bodyColors), which says which filament a body prints
// in: a body can print in slot 2 orange PLA and still look like brushed
// aluminium on screen. 3MF export and the toolhead mapping never read this.
//
// The table is engine-neutral on purpose: the three.js viewport, GLB export and
// both offline renderers (LuxCore, Cycles) translate the same numbers, so a
// preset looks like itself everywhere. Values are physically based (metalness,
// roughness, index of refraction, transmission); colours are sRGB hex.

export type AppearanceKind = "opaque" | "glass" | "wood";

export interface AppearancePreset {
  id: string;
  /** i18n key under appearance.preset */
  label: string;
  kind: AppearanceKind;
  /** default colour (sRGB hex); the user's own colour replaces it */
  color: string;
  metalness: number;
  roughness: number;
  /** glass: share of light passing through (0..1) */
  transmission?: number;
  /** glass: index of refraction */
  ior?: number;
  /** wood: the darker grain colour; the main colour is the light wood */
  grain?: string;
  /** a clear-coat layer on top (car paint, lacquered wood) */
  clearcoat?: number;
}

export const APPEARANCE_PRESETS: readonly AppearancePreset[] = [
  // the look every body has without an appearance (render.ts), so picking only
  // a colour changes nothing else
  { id: "plastic-satin", label: "plasticSatin", kind: "opaque", color: "#9aa7b4", metalness: 0.1, roughness: 0.55 },
  { id: "plastic-gloss", label: "plasticGloss", kind: "opaque", color: "#c8ccd2", metalness: 0, roughness: 0.25 },
  { id: "plastic-matte", label: "plasticMatte", kind: "opaque", color: "#c8ccd2", metalness: 0, roughness: 0.7 },
  { id: "rubber", label: "rubber", kind: "opaque", color: "#2a2a2c", metalness: 0, roughness: 0.9 },
  { id: "aluminium-brushed", label: "aluminiumBrushed", kind: "opaque", color: "#d4d7da", metalness: 1, roughness: 0.35 },
  { id: "aluminium-polished", label: "aluminiumPolished", kind: "opaque", color: "#e8eaec", metalness: 1, roughness: 0.08 },
  { id: "steel", label: "steel", kind: "opaque", color: "#a9adb2", metalness: 1, roughness: 0.3 },
  { id: "chrome", label: "chrome", kind: "opaque", color: "#f2f3f5", metalness: 1, roughness: 0.02 },
  { id: "brass", label: "brass", kind: "opaque", color: "#e0b85a", metalness: 1, roughness: 0.2 },
  { id: "copper", label: "copper", kind: "opaque", color: "#e09a72", metalness: 1, roughness: 0.2 },
  { id: "gold", label: "gold", kind: "opaque", color: "#f5cf6a", metalness: 1, roughness: 0.12 },
  { id: "glass", label: "glass", kind: "glass", color: "#ffffff", metalness: 0, roughness: 0, transmission: 1, ior: 1.5 },
  { id: "plexi", label: "plexi", kind: "glass", color: "#8cc8ff", metalness: 0, roughness: 0.02, transmission: 0.95, ior: 1.49 },
  { id: "wood-light", label: "woodLight", kind: "wood", color: "#d9b07a", grain: "#a87a48", metalness: 0, roughness: 0.6, clearcoat: 0.3 },
  { id: "wood-dark", label: "woodDark", kind: "wood", color: "#7a4e2e", grain: "#4a2c18", metalness: 0, roughness: 0.55, clearcoat: 0.3 },
];

const BY_ID = new Map(APPEARANCE_PRESETS.map((p) => [p.id, p]));

export function appearancePreset(id: string): AppearancePreset | undefined {
  return BY_ID.get(id);
}

/** What a body carries in the document: a preset, and optionally the user's own
 *  colour and roughness on top of it. Absent = the body looks as it always did
 *  (its print colour on the default satin plastic). */
export interface BodyAppearance {
  preset: string;
  color?: string;
  roughness?: number;
}

/** The preset with the body's own overrides applied: what every consumer
 *  (viewport, GLB, renderers) draws. Null for an unknown preset id. */
export function resolveAppearance(a: BodyAppearance): AppearancePreset | null {
  const p = appearancePreset(a.preset);
  if (!p) return null;
  return {
    ...p,
    ...(a.color ? { color: a.color } : {}),
    ...(a.roughness != null ? { roughness: a.roughness } : {}),
  };
}

/** What GLB export (and later the renderers) receive per body: the resolved
 *  numbers, so the sidecar needs no copy of the preset table. */
export interface ExportLook {
  color: string;
  metalness: number;
  roughness: number;
  transmission?: number;
  ior?: number;
}

export function exportLooks(map: Readonly<Record<string, BodyAppearance>>): Record<string, ExportLook> {
  const out: Record<string, ExportLook> = {};
  for (const [id, a] of Object.entries(map)) {
    const p = resolveAppearance(a);
    if (!p) continue;
    out[id] = {
      color: p.color,
      metalness: p.metalness,
      roughness: p.roughness,
      ...(p.transmission ? { transmission: p.transmission, ior: p.ior ?? 1.5 } : {}),
    };
  }
  return out;
}

const HEX = /^#[0-9a-f]{6}$/i;

/** A file from someone else is untrusted: keep only well-formed entries.
 *  Unknown presets are DROPPED, not kept: a newer build's preset would draw as
 *  nothing here, and keeping it would only carry it forward unseen. */
export function sanitizeBodyAppearance(raw: unknown): Record<string, BodyAppearance> {
  const out: Record<string, BodyAppearance> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== "object") continue;
    const { preset, color, roughness } = v as Record<string, unknown>;
    if (typeof preset !== "string" || !BY_ID.has(preset)) continue;
    const a: BodyAppearance = { preset };
    if (typeof color === "string" && HEX.test(color)) a.color = color.toLowerCase();
    if (typeof roughness === "number" && Number.isFinite(roughness)) a.roughness = Math.min(1, Math.max(0, roughness));
    out[id] = a;
  }
  return out;
}
