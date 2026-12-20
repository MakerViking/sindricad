// The appearance → three.js material mapping. The colour is deliberately NOT
// on the material (selection paints vertex colours, and a material colour would
// tint the highlight), so these check what IS on it.
import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { APPEARANCE_PRESETS, appearancePreset } from "../appearance/presets";
import { applyLook, DEFAULT_LOOK, DEFAULT_METALNESS, DEFAULT_ROUGHNESS, lookFromPreset } from "./bodyLook";

const mesh = () => {
  const m = new THREE.Mesh(new THREE.BoxGeometry(80, 20, 10), new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true }));
  return m;
};
const env = new THREE.Texture();

describe("lookFromPreset", () => {
  it("no appearance is exactly render.ts's default", () => {
    expect(lookFromPreset(null)).toBe(DEFAULT_LOOK);
    expect(DEFAULT_LOOK).toMatchObject({ metalness: DEFAULT_METALNESS, roughness: DEFAULT_ROUGHNESS, opacity: 1, reflect: false });
  });

  it("the satin preset matches the default look, so a colour-only pick changes nothing else", () => {
    const l = lookFromPreset(appearancePreset("plastic-satin")!);
    expect([l.metalness, l.roughness, l.opacity]).toEqual([DEFAULT_METALNESS, DEFAULT_ROUGHNESS, 1]);
  });

  it("glass is see-through but keeps some body; metals and plastics are opaque", () => {
    for (const p of APPEARANCE_PRESETS) {
      const l = lookFromPreset(p);
      if (p.kind === "glass") {
        expect(l.opacity).toBeGreaterThan(0.1);
        expect(l.opacity).toBeLessThan(0.5);
      } else expect(l.opacity).toBe(1);
    }
  });

  it("wood carries a grain darker than the wood, per channel", () => {
    const l = lookFromPreset(appearancePreset("wood-dark")!);
    expect(l.grain).not.toBeNull();
    for (const c of [l.grain!.r, l.grain!.g, l.grain!.b]) {
      expect(c).toBeGreaterThan(0);
      expect(c).toBeLessThan(1);
    }
  });
});

describe("applyLook", () => {
  it("puts metalness, roughness and the reflection map on, and takes them off again", () => {
    const m = mesh();
    applyLook(m, lookFromPreset(appearancePreset("chrome")!), env, false);
    const mat = m.material as THREE.MeshStandardMaterial;
    expect(mat.metalness).toBe(1);
    expect(mat.envMap).toBe(env);
    expect(mat.color.getHex()).toBe(0xffffff); // never tinted: highlight lives in vertex colours
    applyLook(m, DEFAULT_LOOK, env, false);
    expect(mat.metalness).toBe(DEFAULT_METALNESS);
    expect(mat.envMap).toBeNull();
  });

  it("glass turns transparent without writing depth, and stays glass through a sketch's fade", () => {
    const m = mesh();
    const glass = lookFromPreset(appearancePreset("glass")!);
    applyLook(m, glass, env, false);
    const mat = m.material as THREE.MeshStandardMaterial;
    expect(mat.transparent).toBe(true);
    expect(mat.depthWrite).toBe(false);
    applyLook(m, glass, env, true); // sketch mode: whichever is more see-through
    expect(mat.opacity).toBe(Math.min(glass.opacity, 0.25));
    applyLook(m, glass, env, false);
    expect(mat.opacity).toBe(glass.opacity);
  });

  it("an opaque body fades in sketch mode and comes back solid", () => {
    const m = mesh();
    applyLook(m, DEFAULT_LOOK, null, true);
    const mat = m.material as THREE.MeshStandardMaterial;
    expect([mat.transparent, mat.opacity, mat.depthWrite]).toEqual([true, 0.25, false]);
    applyLook(m, DEFAULT_LOOK, null, false);
    expect([mat.transparent, mat.opacity, mat.depthWrite]).toEqual([false, 1, true]);
  });

  it("wood installs its grain shader once and removes it when the body stops being wood", () => {
    const m = mesh();
    const mat = m.material as THREE.MeshStandardMaterial;
    applyLook(m, lookFromPreset(appearancePreset("wood-light")!), env, false);
    expect(mat.userData.wood).toBeTruthy();
    expect(mat.customProgramCacheKey()).toBe("sindri-wood-v1");
    const shader = { uniforms: {}, vertexShader: "#include <common>\n#include <begin_vertex>", fragmentShader: "#include <common>\n#include <color_fragment>" };
    mat.onBeforeCompile(shader as unknown as THREE.WebGLProgramParametersWithUniforms, undefined as unknown as THREE.WebGLRenderer);
    expect(shader.fragmentShader).toContain("uWoodGrain");
    expect(Object.keys(shader.uniforms)).toContain("uWoodAxis");
    applyLook(m, lookFromPreset(appearancePreset("steel")!), env, false);
    expect(mat.userData.wood).toBeUndefined();
    expect(mat.customProgramCacheKey()).not.toBe("sindri-wood-v1");
  });

  it("leaves a zebra or other overlay material alone", () => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.ShaderMaterial());
    expect(() => applyLook(m, lookFromPreset(appearancePreset("gold")!), env, false)).not.toThrow();
  });
});
