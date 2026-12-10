// File > Save Image (Doug: "turn off the background grid to show a presentation
// image for display/advertising"). The oracle is what the renderer is handed AT
// THE MOMENT IT DRAWS, read by a stand-in renderer: which objects are visible,
// which colours the faces and edges carry, which clear colour is set. And the
// state afterwards, compared field by field with the state before, because the
// shot renders through the LIVE renderer and scene: anything it forgets to put
// back is a broken viewport.
import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { AdaptiveGrid } from "./scene";
import { BodyEdges } from "./edgeLines";
import { BASE_COLOR, type BodyMesh } from "./render";
import {
  alphaFromBlackWhite,
  isolateForShot,
  renderShot,
  shotCamera,
  shotFileName,
  shotPixelSize,
  supersampleFactor,
  withPngExtension,
  type ShotEnv,
  type ShotOptions,
  type ShotRenderer,
} from "./presentationShot";

const SELECT = new THREE.Color(0xff7a3c);

/** A two-triangle body whose faces are painted `paint` over a `base` colour,
 *  the way highlight.ts leaves a selected face. */
function body(id: string, base: THREE.Color, paint: THREE.Color | null, x = 0): BodyMesh {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute([x, 0, 0, x + 1, 0, 0, x, 1, 0, x + 1, 1, 0], 3));
  geo.setIndex([0, 1, 2, 1, 3, 2]);
  const baseColors = new Float32Array(12);
  for (let v = 0; v < 4; v++) baseColors.set([base.r, base.g, base.b], v * 3);
  const live = baseColors.slice();
  if (paint) for (let v = 0; v < 4; v++) live.set([paint.r, paint.g, paint.b], v * 3);
  geo.setAttribute("color", new THREE.BufferAttribute(live, 3));
  const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ vertexColors: true }));
  mesh.name = `body:${id}`;
  const edges = new BodyEdges([{ id: `${id}-e`, body: id, points: [[x, 0, 0], [x + 1, 0, 0]] }], new THREE.Vector2(800, 600));
  edges.object.name = `edges:${id}`;
  return {
    id, name: id, faceStart: 0, faceCount: 1, mesh, faceIds: [0, 0], edges, baseColors,
    faceTriangles: new Map([[0, [0, 1]]]),
  };
}

/** The live scene as the viewport builds it (scene.ts + viewport.ts): lights,
 *  ground grid, origin axes, origin planes, a datum plane, a sketch overlay, a
 *  measure marker, the model group with two bodies (one hidden by the user, one
 *  with a selected face and a hovered edge) plus curvature combs, and the
 *  section caps. */
function liveScene() {
  const scene = new THREE.Scene();
  scene.add(new THREE.DirectionalLight(0xffffff, 2), new THREE.HemisphereLight(0xbfd4ff, 0x202428, 0.6));
  const grid = new AdaptiveGrid(scene);
  grid.update(0, 0, 0.1, 0);
  grid.group.name = "grid";
  const axes = new THREE.AxesHelper(20);
  axes.name = "axes";
  scene.add(axes);
  const planeXY = new THREE.Mesh(new THREE.PlaneGeometry(60, 60), new THREE.MeshBasicMaterial());
  planeXY.name = "plane:XY";
  planeXY.visible = true; // the user is hovering it
  const planeXZ = planeXY.clone();
  planeXZ.name = "plane:XZ";
  planeXZ.visible = false;
  scene.add(planeXY, planeXZ);
  const datums = new THREE.Group();
  datums.name = "datums";
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), new THREE.MeshBasicMaterial());
  quad.name = "datum:1";
  datums.add(quad);
  scene.add(datums);
  const sketch = new THREE.Group();
  sketch.name = "sketchOverlay";
  scene.add(sketch);
  const measure = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineBasicMaterial());
  measure.name = "measure";
  scene.add(measure);
  const caps = new THREE.Group();
  caps.name = "caps";
  scene.add(caps);

  const modelGroup = new THREE.Group();
  modelGroup.name = "model";
  scene.add(modelGroup);
  const a = body("a", new THREE.Color(0x3366cc), SELECT); // a selected face
  const b = body("b", BASE_COLOR, null, 2);
  b.mesh.visible = false; // hidden by the user (eye icon)
  b.edges.setBodyVisible(false);
  a.edges.setColor(0, new THREE.Color(0xffd089)); // a hovered edge
  a.edges.material.linewidth = 2.8; // the fillet tool's emphasis
  for (const x of [a, b]) modelGroup.add(x.mesh, x.edges.object);
  const combs = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial());
  combs.name = "combs";
  modelGroup.add(combs);
  return { scene, grid, bodies: [a, b], caps };
}

/** Is `o` drawn: it and every ancestor visible. */
function drawn(o: THREE.Object3D): boolean {
  for (let p: THREE.Object3D | null = o; p; p = p.parent) if (!p.visible) return false;
  return true;
}

function named(scene: THREE.Scene, name: string): THREE.Object3D {
  const o = scene.getObjectByName(name);
  if (!o) throw new Error(`no ${name}`);
  return o;
}

interface Frame {
  drawn: Record<string, boolean>;
  faceA: number[];
  edgeA: number[];
  edgeWidthA: number;
  clear: number;
  size: [number, number];
  ratio: number;
  camAspect: number;
}

/** A renderer that draws nothing and remembers what it was asked to draw. */
function fakeRenderer(
  scene: THREE.Scene,
  bodies: BodyMesh[],
  opts: { throwOnRender?: boolean } = {},
) {
  let ratio = 1.5;
  const size = new THREE.Vector2(800, 500);
  const clear = new THREE.Color(0x1a1d21);
  let alpha = 1;
  const frames: Frame[] = [];
  const names = ["grid", "axes", "plane:XY", "plane:XZ", "datum:1", "sketchOverlay", "measure", "combs",
    "body:a", "body:b", "edges:a", "edges:b", "caps"];
  const r: ShotRenderer = {
    getPixelRatio: () => ratio,
    setPixelRatio: (v: number) => { ratio = v; },
    getSize: (t: THREE.Vector2) => t.copy(size),
    setSize: (w: number, h: number) => { size.set(w, h); },
    getClearColor: (t: THREE.Color) => t.copy(clear),
    getClearAlpha: () => alpha,
    setClearColor: (c: THREE.ColorRepresentation, a = 1) => { clear.set(c); alpha = a; },
    render: (_s: THREE.Object3D, cam: THREE.Camera) => {
      if (opts.throwOnRender) throw new Error("context lost");
      const a = bodies[0]!;
      frames.push({
        drawn: Object.fromEntries(names.map((n) => [n, drawn(named(scene, n))])),
        faceA: [...(a.mesh.geometry.getAttribute("color").array as Float32Array)],
        edgeA: [...((a.edges.object.geometry.attributes.instanceColorStart as THREE.InterleavedBufferAttribute).data.array as Float32Array)],
        edgeWidthA: a.edges.material.linewidth,
        clear: clear.getHex(),
        size: [size.x, size.y],
        ratio,
        camAspect: (cam as THREE.PerspectiveCamera).aspect,
      });
    },
  } as unknown as ShotRenderer;
  return { r, frames, state: () => ({ ratio, size: [size.x, size.y], clear: clear.getHex(), alpha }) };
}

/** Everything about the live scene a shot could leave changed. */
function snapshot(scene: THREE.Scene, bodies: BodyMesh[], cam: THREE.PerspectiveCamera) {
  const vis: Record<string, boolean> = {};
  scene.traverse((o) => { vis[`${o.name}#${o.id}`] = o.visible; });
  return {
    vis,
    faces: bodies.map((b) => [...(b.mesh.geometry.getAttribute("color").array as Float32Array)]),
    edges: bodies.map((b) => [...((b.edges.object.geometry.attributes.instanceColorStart as THREE.InterleavedBufferAttribute).data.array as Float32Array)]),
    widths: bodies.map((b) => b.edges.material.linewidth),
    cam: { aspect: cam.aspect, fov: cam.fov, proj: [...cam.projectionMatrix.elements], pos: cam.position.toArray() },
  };
}

function env(
  scene: THREE.Scene,
  bodies: BodyMesh[],
  caps: THREE.Object3D,
  r: ShotRenderer,
  cam: THREE.Camera,
  lines: { set: [number, number][]; restored: number },
): ShotEnv {
  return {
    renderer: r,
    scene,
    camera: cam,
    viewSize: { width: 800, height: 500 },
    devicePixelRatio: 1,
    maxSide: 8192,
    bodies,
    edges: bodies.map((b) => b.edges),
    keep: [caps],
    setLineResolution: (w, h) => { lines.set.push([w, h]); },
    restoreLineResolution: () => { lines.restored++; },
    grab: (w, h) => new Uint8ClampedArray(w * h * 4),
  };
}

const r6 = (xs: number[]) => xs.map((v) => Math.round(v * 1e6) / 1e6);

describe("Save Image renders a clean shot", () => {
  const run = (opts: ShotOptions, extra: { throwOnRender?: boolean } = {}) => {
    const { scene, bodies, caps } = liveScene();
    const cam = new THREE.PerspectiveCamera(45, 800 / 500, 1, 1000);
    cam.position.set(50, -80, 60);
    cam.updateMatrixWorld();
    const fake = fakeRenderer(scene, bodies, extra);
    const lines = { set: [] as [number, number][], restored: 0 };
    const before = snapshot(scene, bodies, cam);
    const stateBefore = fake.state();
    let threw: unknown = null;
    let img = null;
    try {
      img = renderShot(env(scene, bodies, caps, fake.r, cam, lines), opts);
    } catch (e) {
      threw = e;
    }
    return { scene, bodies, cam, fake, lines, before, stateBefore, after: snapshot(scene, bodies, cam), img, threw };
  };

  it("draws the bodies and nothing else: no grid, axes, planes, datums, sketch, markers or combs", () => {
    const { fake } = run({ background: "viewport", size: "window", edges: true });
    expect(fake.frames).toHaveLength(1);
    const d = fake.frames[0]!.drawn;
    for (const gone of ["grid", "axes", "plane:XY", "plane:XZ", "datum:1", "sketchOverlay", "measure", "combs"]) {
      expect(d[gone], `${gone} is in the picture`).toBe(false);
    }
    expect(d["body:a"], "the visible body is missing").toBe(true);
    expect(d["edges:a"], "its edges are missing").toBe(true);
    expect(d["caps"], "a section cut's caps are missing").toBe(true);
    // a body the user hid stays hidden: the shot only ever hides
    expect(d["body:b"]).toBe(false);
    expect(d["edges:b"]).toBe(false);
  });

  it("leaves edges out when asked", () => {
    const { fake } = run({ background: "viewport", size: "window", edges: false });
    expect(fake.frames[0]!.drawn["edges:a"]).toBe(false);
    expect(fake.frames[0]!.drawn["body:a"]).toBe(true);
  });

  it("paints out selection and hover: faces at their base colour, edges idle and at idle width", () => {
    const { fake, bodies } = run({ background: "viewport", size: "window", edges: true });
    const f = fake.frames[0]!;
    expect(r6(f.faceA), "a selected face kept its orange").toEqual(r6([...bodies[0]!.baseColors]));
    const idle = new BodyEdges([{ id: "x", body: "x", points: [[0, 0, 0], [1, 0, 0]] }], new THREE.Vector2(1, 1));
    const idleCol = [...((idle.object.geometry.attributes.instanceColorStart as THREE.InterleavedBufferAttribute).data.array as Float32Array)];
    expect(r6(f.edgeA), "a hovered edge kept its tint").toEqual(r6(idleCol));
    expect(f.edgeWidthA).toBe(1.6);
  });

  it("puts every piece of live state back exactly", () => {
    const { before, after, stateBefore, fake, lines } = run({ background: "white", size: "uhd", edges: false });
    expect(after.vis).toEqual(before.vis);
    expect(after.faces, "the selected face lost its highlight").toEqual(before.faces);
    expect(after.edges, "the hovered edge lost its tint").toEqual(before.edges);
    expect(after.widths).toEqual(before.widths);
    expect(after.cam, "the live camera was changed").toEqual(before.cam);
    expect(fake.state()).toEqual(stateBefore);
    expect(lines.restored).toBe(1);
  });

  it("puts everything back when the render throws", () => {
    const { before, after, stateBefore, fake, threw, lines } = run(
      { background: "transparent", size: "window2x", edges: true },
      { throwOnRender: true },
    );
    expect(threw).toBeInstanceOf(Error);
    expect(after).toEqual(before);
    expect(fake.state()).toEqual(stateBefore);
    expect(lines.restored).toBe(1);
  });

  it("renders at the size asked, with the background asked", () => {
    const white = run({ background: "white", size: "fhd", edges: true });
    expect(white.img).toMatchObject({ width: 1920, height: 1080 });
    expect(white.img!.data.length).toBe(1920 * 1080 * 4);
    // 1920x1080 is supersampled: drawn at twice the size
    expect(white.fake.frames[0]!.size).toEqual([3840, 2160]);
    expect(white.fake.frames[0]!.ratio).toBe(1);
    expect(white.fake.frames[0]!.clear).toBe(0xffffff);
    expect(white.fake.frames[0]!.camAspect).toBeCloseTo(1920 / 1080);

    const view = run({ background: "viewport", size: "window", edges: true });
    expect(view.fake.frames[0]!.clear, "the viewport background was not kept").toBe(0x1a1d21);

    // transparent: one render on black, one on white
    const clear = run({ background: "transparent", size: "uhd", edges: true });
    expect(clear.fake.frames.map((f) => f.clear)).toEqual([0x000000, 0xffffff]);
    expect(clear.fake.frames[0]!.size, "4K is drawn 1:1").toEqual([3840, 2160]);
  });

  it("scales edge width with the picture, not with the window", () => {
    const { lines } = run({ background: "viewport", size: "window2x", edges: true });
    // a 2x picture of an 800x500 view: lines measured against the window size,
    // so they come out twice as thick in pixels, as heavy relative to the part
    expect(lines.set).toEqual([[800, 500]]);
  });
});

describe("isolateForShot", () => {
  it("never shows what was hidden, and restores only what it hid", () => {
    const root = new THREE.Group();
    const keep = new THREE.Mesh();
    keep.visible = false;
    const holder = new THREE.Group();
    holder.add(keep);
    const other = new THREE.Mesh();
    const alreadyHidden = new THREE.Mesh();
    alreadyHidden.visible = false;
    root.add(holder, other, alreadyHidden);
    const undo = isolateForShot(root, [keep]);
    expect([holder.visible, keep.visible, other.visible, alreadyHidden.visible]).toEqual([true, false, false, false]);
    undo();
    expect([holder.visible, keep.visible, other.visible, alreadyHidden.visible]).toEqual([true, false, true, false]);
  });
});

describe("transparent background from a black and a white render", () => {
  it("recovers coverage and colour, edge pixels included", () => {
    const model = [100, 150, 200];
    // pixel 0: fully covered; pixel 1: empty; pixel 2: half covered
    const blend = (bg: number, a: number) => model.map((c) => Math.round(c * a + bg * (1 - a)));
    const black = new Uint8ClampedArray([...model, 255, 0, 0, 0, 255, ...blend(0, 0.5), 255]);
    const white = new Uint8ClampedArray([...model, 255, 255, 255, 255, 255, ...blend(255, 0.5), 255]);
    const out = alphaFromBlackWhite(black, white, new Uint8ClampedArray(12));
    expect([...out.slice(0, 4)]).toEqual([100, 150, 200, 255]);
    expect(out[7], "the background is not see-through").toBe(0);
    expect(out[11]).toBeGreaterThanOrEqual(127);
    expect(out[11]).toBeLessThanOrEqual(129);
    for (let i = 0; i < 3; i++) expect(Math.abs(out[8 + i]! - model[i]!)).toBeLessThanOrEqual(2);
  });
});

describe("shot geometry", () => {
  it("sizes: the window in device pixels, twice that, and the fixed ones", () => {
    const v = { width: 1000, height: 600 };
    expect(shotPixelSize("window", v, 1)).toEqual({ width: 1000, height: 600 });
    expect(shotPixelSize("window", v, 1.5)).toEqual({ width: 1500, height: 900 });
    expect(shotPixelSize("window2x", v, 1)).toEqual({ width: 2000, height: 1200 });
    expect(shotPixelSize("fhd", v, 2)).toEqual({ width: 1920, height: 1080 });
    expect(shotPixelSize("uhd", v, 1)).toEqual({ width: 3840, height: 2160 });
    // over the GPU's limit: shrunk, shape kept
    expect(shotPixelSize("window2x", { width: 4000, height: 2000 }, 2, 8192)).toEqual({ width: 8192, height: 4096 });
  });

  it("supersamples unless that would pass the limits", () => {
    expect(supersampleFactor(1920, 1080, 8192)).toBe(2);
    expect(supersampleFactor(3840, 2160, 16384)).toBe(1);
    expect(supersampleFactor(3000, 1000, 4096)).toBe(1);
  });

  it("a differently shaped picture shows MORE than the window, never less", () => {
    const live = new THREE.PerspectiveCamera(40, 2, 1, 100);
    const halfW = (c: THREE.PerspectiveCamera) => Math.tan(THREE.MathUtils.degToRad(c.fov / 2)) * c.aspect;
    const halfH = (c: THREE.PerspectiveCamera) => Math.tan(THREE.MathUtils.degToRad(c.fov / 2));
    const tall = shotCamera(live, 2, 1) as THREE.PerspectiveCamera;
    expect(halfW(tall)).toBeCloseTo(halfW(live)); // same width
    expect(halfH(tall)).toBeGreaterThan(halfH(live));
    const wide = shotCamera(live, 2, 3) as THREE.PerspectiveCamera;
    expect(halfH(wide)).toBeCloseTo(halfH(live)); // same height
    expect(halfW(wide)).toBeGreaterThan(halfW(live));
    expect(live.aspect, "the live camera was touched").toBe(2);

    const ortho = new THREE.OrthographicCamera(-100, 100, 50, -50, 1, 100);
    const o = shotCamera(ortho, 2, 1) as THREE.OrthographicCamera;
    expect([o.left, o.right, o.top, o.bottom]).toEqual([-100, 100, 100, -100]);
    expect([ortho.left, ortho.top]).toEqual([-100, 50]);
  });

  it("names the file after the document, as a PNG", () => {
    expect(shotFileName("Bracket.sindri")).toBe("Bracket.png");
    expect(shotFileName("a/b:c")).toBe("a_b_c.png");
    expect(shotFileName("")).toBe("image.png");
    expect(withPngExtension("/home/me/shot")).toBe("/home/me/shot.png");
    expect(withPngExtension("/home/me/shot.PNG")).toBe("/home/me/shot.PNG");
  });
});
