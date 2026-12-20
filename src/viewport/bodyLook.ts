// A body's appearance (appearance/presets.ts) turned into its three.js
// material: metalness, roughness, reflections, see-through glass, wood grain.
//
// The COLOUR is not set here. It stays in the vertex colours (main.ts
// computeBodyPaint → Highlighter.setBase), because selection and hover paint
// those same vertex colours: a colour on material.color would tint the orange
// highlight. material.color stays white, as render.ts builds it.
//
// Reflections come from one shared studio environment (RoomEnvironment through
// PMREM), set per material, never on the scene: a body with no appearance keeps
// exactly the look it always had.

import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import type { AppearancePreset } from "../appearance/presets";

/** what render.ts gives every body: satin plastic, lit by the scene lights only */
export const DEFAULT_METALNESS = 0.1;
export const DEFAULT_ROUGHNESS = 0.55;

/** see-through share of a glass preset on screen: a real glass is nearly
 *  invisible, which makes a part hard to work on, so it keeps some body */
const GLASS_OPACITY = 0.28;

export interface BodyLook {
  metalness: number;
  roughness: number;
  /** 1 = opaque */
  opacity: number;
  /** reflect the studio environment */
  reflect: boolean;
  /** wood: the grain colour as a multiple of the wood colour, per channel */
  grain: THREE.Color | null;
}

export const DEFAULT_LOOK: BodyLook = {
  metalness: DEFAULT_METALNESS,
  roughness: DEFAULT_ROUGHNESS,
  opacity: 1,
  reflect: false,
  grain: null,
};

export function lookFromPreset(p: AppearancePreset | null): BodyLook {
  if (!p) return DEFAULT_LOOK;
  let grain: THREE.Color | null = null;
  if (p.kind === "wood" && p.grain) {
    const base = new THREE.Color(p.color);
    const dark = new THREE.Color(p.grain);
    const ratio = (d: number, b: number) => (b > 1e-4 ? Math.min(1, d / b) : 1);
    grain = new THREE.Color(ratio(dark.r, base.r), ratio(dark.g, base.g), ratio(dark.b, base.b));
  }
  return {
    metalness: p.metalness,
    roughness: p.roughness,
    opacity: p.kind === "glass" ? Math.max(GLASS_OPACITY, 1 - (p.transmission ?? 1) + GLASS_OPACITY) : 1,
    reflect: true,
    grain,
  };
}

let sharedEnv: THREE.Texture | null = null;
/** The studio reflection map, made once per renderer (PMREM needs it). */
export function studioEnvironment(renderer: THREE.WebGLRenderer): THREE.Texture {
  if (!sharedEnv) {
    const pmrem = new THREE.PMREMGenerator(renderer);
    sharedEnv = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    pmrem.dispose();
  }
  return sharedEnv;
}

/** The body's axis and centre for the wood grain: the rings run around the
 *  body's longest side, the way a board is cut along the trunk. */
function woodFrame(mesh: THREE.Mesh): { axis: THREE.Vector3; center: THREE.Vector3 } {
  const geo = mesh.geometry;
  if (!geo.boundingBox) geo.computeBoundingBox();
  const box = geo.boundingBox!;
  const size = box.getSize(new THREE.Vector3());
  const axis = size.x >= size.y && size.x >= size.z ? new THREE.Vector3(1, 0, 0)
    : size.y >= size.z ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1);
  // off-centre, so a board's face shows long grain lines instead of a bullseye
  const center = box.getCenter(new THREE.Vector3());
  const across = new THREE.Vector3(1, 1, 1).sub(axis).multiply(size);
  center.addScaledVector(across, -1.7);
  return { axis, center };
}

const WOOD_KEY = "sindri-wood-v1";

function installWood(mat: THREE.MeshStandardMaterial, grain: THREE.Color, mesh: THREE.Mesh): void {
  const { axis, center } = woodFrame(mesh);
  const u = {
    uWoodGrain: { value: grain.clone() },
    uWoodAxis: { value: axis },
    uWoodCenter: { value: center },
  };
  mat.userData.wood = u;
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, u);
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vWoodPos;")
      .replace("#include <begin_vertex>", "#include <begin_vertex>\nvWoodPos = position;"); // i18n-ignore GLSL
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        "#include <common>\nvarying vec3 vWoodPos;\nuniform vec3 uWoodGrain;\nuniform vec3 uWoodAxis;\nuniform vec3 uWoodCenter;",
      )
      .replace(
        "#include <color_fragment>",
        `#include <color_fragment>
        {
          vec3 d = vWoodPos - uWoodCenter;
          float along = dot(d, uWoodAxis);
          float r = length(d - along * uWoodAxis);
          // growth rings (~1.6 mm apart) wobbling along the board, plus fine streaks
          float ring = r * 0.62 + sin(along * 0.045) * 1.3 + sin(along * 0.011 + r * 0.05) * 2.0;
          float band = smoothstep(0.0, 0.35, fract(ring)) * smoothstep(1.0, 0.55, fract(ring));
          float streak = 0.5 + 0.5 * sin(along * 0.9 + r * 7.0);
          float k = clamp(band * 0.85 + streak * 0.12, 0.0, 1.0);
          diffuseColor.rgb *= mix(vec3(1.0), uWoodGrain, k);
        }`,
      );
  };
  mat.customProgramCacheKey = () => WOOD_KEY;
}

function removeWood(mat: THREE.MeshStandardMaterial): void {
  if (!mat.userData.wood) return;
  delete mat.userData.wood;
  mat.onBeforeCompile = () => {};
  mat.customProgramCacheKey = THREE.Material.prototype.customProgramCacheKey;
  mat.needsUpdate = true;
}

/** Put `look` on a body's material. `dimmed` = sketch mode fades every body:
 *  a glass body takes whichever is more see-through. */
export function applyLook(mesh: THREE.Mesh, look: BodyLook, env: THREE.Texture | null, dimmed: boolean): void {
  const mat = mesh.material;
  if (!(mat instanceof THREE.MeshStandardMaterial)) return; // zebra or another overlay owns it
  mat.metalness = look.metalness;
  mat.roughness = look.roughness;
  const envMap = look.reflect ? env : null;
  if (mat.envMap !== envMap) {
    mat.envMap = envMap;
    mat.needsUpdate = true;
  }
  const opacity = Math.min(look.opacity, dimmed ? 0.25 : 1);
  const transparent = opacity < 1;
  if (mat.transparent !== transparent) mat.needsUpdate = true;
  mat.transparent = transparent;
  mat.opacity = opacity;
  mat.depthWrite = !transparent;
  if (look.grain) {
    const cur = mat.userData.wood as { uWoodGrain: { value: THREE.Color } } | undefined;
    if (cur) cur.uWoodGrain.value.copy(look.grain);
    else {
      installWood(mat, look.grain, mesh);
      mat.needsUpdate = true;
    }
  } else removeWood(mat);
}

/** Does this look differ from what render.ts builds? (Skips work on the many
 *  bodies of an assembly that have no appearance.) */
export function isDefaultLook(look: BodyLook): boolean {
  return look === DEFAULT_LOOK;
}
