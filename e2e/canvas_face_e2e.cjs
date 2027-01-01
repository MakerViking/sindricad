// Canvas, the two things the main e2e (canvas_e2e.cjs) does not reach, driven
// in a real browser against a real sidecar:
//
//   A. Sketching over a canvas: it stays drawn while a sketch is open on its
//      plane, and the line tool's clicks pass straight through it (a canvas
//      never takes a pick) — the line lands where it was clicked.
//   B. A canvas on a body FACE follows the face: inserted on the top of a 10 mm
//      box, it rises to 25 mm when the extrude is changed to 25, the way a
//      sketch on that face does. The document's cached plane stays at 10, so
//      the move can only have come from re-finding the face after the build.
//   C. Its face goes away (the extrude suppressed): the canvas stays where it
//      was and its Browser row turns amber saying why; the face comes back and
//      the flag clears.
//   A2. Fit frames a canvas when there is no model.
//   D. On a side wall the picture stands upright, and while one canvas is in
//      the editor a double-click on another is refused with a message.
//   Also: opening another document closes the editor, and where a face was
//   found is written into the canvas's saved plane with no undo step.
//
// Usage, from the repo root, with vite and a sidecar on side ports:
//   SC_TOKEN=<token> SC_URL=http://localhost:5191 node e2e/canvas_face_e2e.cjs
// SC_CONTROL_NO_FOLLOW=1 turns the post-build face re-find off: the follow
// check must then FAIL (the negative control). SC_CONTROL_NO_FIT=1 takes the
// canvases out of Fit: the framing check must then FAIL.
const { chromium } = require("playwright-core");
const { guardPage } = require("./lib/page_guard.cjs");
const fs = require("fs");
const path = require("path");
const { testPng } = require("./lib/canvas_kit.cjs");

const TOKEN = process.env.SC_TOKEN;
if (!TOKEN) { console.error("set SC_TOKEN"); process.exit(1); }
const URL = process.env.SC_URL || "http://localhost:5173";
const OUT = process.env.SC_OUT || "/tmp/canvas-e2e";
fs.mkdirSync(OUT, { recursive: true });
const PNG_PATH = path.join(OUT, "canvas-test.png");
fs.writeFileSync(PNG_PATH, testPng());
const W = 1400, H = 900;

let fails = 0;
const check = (ok, label, extra) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra !== undefined ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const BOX = {
  version: 5, parameters: {}, paramDefs: {},
  features: [
    { id: "f1", type: "sketch", plane: "XY", entities: [{ id: "e0", type: "rectangle", x: 0, y: 0, width: 60, height: 40 }] },
    { id: "f2", type: "extrude", sketch: "f1", distance: 10, operation: "new",
      regions: [[0, 0, 0]], regionEntities: [["e0"]], regionHoleEntities: [[]], separateBodies: true, hiddenBodies: [] },
  ],
};

async function boot(page) {
  guardPage(page);
  await page.goto(`${URL}/?token=${encodeURIComponent(TOKEN)}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!window.__sindri, null, { timeout: 60000 });
  for (let i = 0; i < 10; i++) {
    if (!(await page.evaluate(() => window.__sindri.busyWhy().choice))) break;
    const close = await page.$(".modal-close");
    if (close) await close.click(); else await page.keyboard.press("Escape");
    await page.waitForTimeout(250);
  }
  const busy = await page.evaluate(() => Object.entries(window.__sindri.busyWhy()).filter(([, v]) => v).map(([k]) => k));
  check(busy.length === 0, "precondition: nothing holds the app", busy.join(",") || "clean");
  await page.evaluate(() => {
    window.__settles = 0;
    window.__sindri.store.onBuild((s) => { if (!s.building) window.__settles++; });
  });
}
const toScreen = (page, w) => page.evaluate((w) => {
  const vp = window.__sindri.viewport;
  return vp.projectToScreen(vp.scene.scene.position.clone().set(w[0], w[1], w[2]));
}, w);
const drawn = (page, id) => page.evaluate((id) => {
  const e = window.__sindri.canvasTool.layer.drawn.get(id);
  if (!e) return null;
  const p = e.mesh.geometry.getAttribute("position");
  return {
    corners: [0, 1, 2, 3].map((i) => [p.getX(i), p.getY(i), p.getZ(i)]),
    textured: !!e.mesh.material.map,
    shown: e.mesh.visible && window.__sindri.canvasTool.layer.group.visible,
  };
}, id);
async function shot(page, name) {
  for (let i = 0; ; i++) {
    try { return fs.writeFileSync(path.join(OUT, name), await page.screenshot({ type: "png" })); } catch (e) {
      if (i >= 3) throw e;
      await page.waitForTimeout(800);
    }
  }
}
/** Insert > Canvas through the ribbon (or its overflow), click `world`, choose the PNG. */
async function insertCanvasAt(page, world, { keepOpen = false } = {}) {
  const btn = page.locator('#ribbon [data-action="insert-canvas"]').first();
  if (await btn.isVisible()) await btn.click();
  else {
    await page.locator("#ribbon .ribbon-overflow:not(.hidden)").first().click();
    await page.locator('.ribbon-overflow-popup [data-action="insert-canvas"]').click();
  }
  await page.waitForFunction(() => window.__sindri.busyWhy().planePick, null, { timeout: 5000 });
  const s = await toScreen(page, world);
  await page.mouse.click(s.x, s.y);
  await page.waitForSelector('#canvas-image-input[data-armed="true"]', { state: "attached", timeout: 15000 });
  await page.setInputFiles("#canvas-image-input", PNG_PATH);
  await page.waitForFunction(() => window.__sindri.canvasTool.active, null, { timeout: 15000 });
  const id = await page.evaluate(() => window.__sindri.canvasTool.editingId);
  await page.waitForFunction((id) => !!window.__sindri.canvasTool.layer.drawn.get(id)?.mesh.material.map, id, { timeout: 10000 });
  if (keepOpen) return id;
  await page.locator('[data-panel="canvas"] [data-panel-action="ok"]').click();
  await page.waitForFunction(() => !window.__sindri.canvasTool.active, null, { timeout: 5000 });
  return id;
}
async function settleAfter(page, fn) {
  const before = await page.evaluate(() => window.__settles);
  await fn();
  await page.waitForFunction((b) => window.__settles > b && !window.__sindri.store.buildState.building, before, { timeout: 120000 });
}

(async () => {
  const executablePath = process.env.SC_CHROME || "/usr/bin/chromium";
  const browser = await chromium.launch({
    ...(fs.existsSync(executablePath) ? { executablePath } : {}),
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"],
  });
  const page = await browser.newPage({ viewport: { width: W, height: H } });
  await boot(page);

  // --- A. sketch over a canvas on XY --------------------------------------------
  await page.evaluate(() => window.__sindri.viewport.setStandardView("top"));
  await page.waitForTimeout(1200);
  const a = await insertCanvasAt(page, [10, 10, 0]);
  await page.locator("#browser .feature-row", { hasText: "XY plane" }).first().click();
  await page.waitForFunction(() => window.__sindri.sketch.active, null, { timeout: 5000 });
  await page.waitForTimeout(800);
  let d = await drawn(page, a);
  check(d && d.shown && d.textured, "the canvas stays drawn while a sketch is open on its plane");
  await page.evaluate(() => window.__sindri.sketch.setTool("line"));
  // both ends ON the picture (it spans x -50..50, y -25..25)
  for (const w of [[-20, 10, 0], [20, 10, 0]]) {
    const s = await toScreen(page, w);
    await page.mouse.click(s.x, s.y);
    await page.waitForTimeout(250);
  }
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  const lines = await page.evaluate(() => window.__sindri.sketch.entities
    .filter((e) => e.type === "line" && !String(e.id).startsWith("__"))
    .map((e) => [e.x1, e.y1, e.x2, e.y2]));
  const hit = lines.find((l) => Math.abs(l[0] + 20) < 0.6 && Math.abs(l[1] - 10) < 0.6 && Math.abs(l[2] - 20) < 0.6 && Math.abs(l[3] - 10) < 0.6);
  check(!!hit, "the line tool's clicks went through the canvas: a line from (-20, 10) to (20, 10)", JSON.stringify(lines));
  await shot(page, "05-sketching-over-canvas.png");
  await page.evaluate(() => window.__sindri.handleAction("finish"));
  await page.waitForFunction(() => !window.__sindri.sketch.active, null, { timeout: 5000 });

  // --- A2. Fit frames a canvas when there is no model ----------------------------
  // Moved 400 mm off the origin first, so the empty-model Fit (a human-scale
  // view of the origin) cannot frame it by accident.
  await page.locator(`#browser [data-row-kind="canvas"][data-row-id="${a}"]`).dblclick();
  await page.waitForFunction(() => window.__sindri.canvasTool.active, null, { timeout: 5000 });
  await page.locator('[data-panel="canvas"] [data-row="x"] input').fill("400");
  await page.locator('[data-panel="canvas"] [data-panel-action="ok"]').click();
  await page.waitForFunction(() => !window.__sindri.canvasTool.active, null, { timeout: 5000 });
  if (process.env.SC_CONTROL_NO_FIT === "1") {
    // CONTROL: Fit without the canvases. The framing check must then FAIL.
    await page.evaluate(() => { window.__sindri.viewport.fitExtra = null; });
  }
  await page.locator("#fit").click();
  await page.waitForTimeout(1500); // Fit is animated
  const framed = await page.evaluate((id) => {
    const c = window.__sindri.canvases().find((x) => x.id === id);
    const vp = window.__sindri.viewport;
    const r = document.getElementById("viewport").getBoundingClientRect();
    const pts = Object.values(c.corners).map((w) => vp.projectToScreen(vp.scene.scene.position.clone().set(...w)));
    const inside = pts.every((p) => p.x > r.left && p.x < r.right && p.y > r.top && p.y < r.bottom);
    const w = Math.max(...pts.map((p) => p.x)) - Math.min(...pts.map((p) => p.x));
    return { inside, frac: w / r.width, x: c.x };
  }, a);
  check(framed.x === 400 && framed.inside && framed.frac > 0.25,
    "Fit frames the canvas when there is no model", `inside=${framed.inside}, ${Math.round(framed.frac * 100)}% of the view wide`);
  await shot(page, "05b-fit-frames-canvas.png");

  // --- B. a canvas on a face follows the face ------------------------------------
  await page.waitForTimeout(500); // let the build that finishing the sketch started go first
  // the editor is open when another document arrives: it must close, not keep
  // a draft of the OLD cv1 to patch into the new document's cv1 on OK
  await page.locator(`#browser [data-row-kind="canvas"][data-row-id="${a}"]`).dblclick();
  await page.waitForFunction(() => window.__sindri.canvasTool.active, null, { timeout: 5000 });
  await page.evaluate((doc) => window.__sindri.store.loadDocument(doc), BOX);
  check(await page.evaluate(() => !window.__sindri.canvasTool.active && !document.querySelector('[data-panel="canvas"]')?.offsetParent),
    "opening another document closes the canvas editor");
  // wait on the CONDITION: a settle from the sketch's own build must not count
  const boxBuilt = await page.waitForFunction(() => {
    const st = window.__sindri.store;
    const m = window.__sindri.viewport.model;
    return !st.buildState.building && (m?.bodies.length ?? 0) === 1 && Math.abs((m.box.max.z - m.box.min.z) - 10) < 1e-3;
  }, null, { timeout: 120000 }).then(() => true, () => false);
  check(boxBuilt, "the 60 x 40 x 10 box built");
  check(await page.evaluate(() => window.__sindri.store.canvases.length === 0), "opening it replaced the earlier canvas");
  await page.evaluate(() => window.__sindri.viewport.setStandardView("iso"));
  await page.waitForTimeout(1500);
  const b = await insertCanvasAt(page, [10, 5, 10]);
  const cb = await page.evaluate((id) => window.__sindri.store.canvas(id), b);
  check(cb.face?.kind === "face" && cb.face?.by === "match" && !!cb.face?.body, "the face pick was kept as a fingerprint (by:\"match\"), on its body",
    JSON.stringify({ by: cb.face?.by, body: cb.face?.body }));
  check(typeof cb.plane === "object" && Math.abs(cb.plane.origin[2] - 10) < 1e-6 && Math.abs(cb.plane.normal[2] - 1) < 1e-6, "on the top face's plane", JSON.stringify(cb.plane));
  check(Math.abs(cb.x - 10) < 0.5 && Math.abs(cb.y - 5) < 0.5, "centred where the face was clicked", `${cb.x.toFixed(2)}, ${cb.y.toFixed(2)}`);
  d = await drawn(page, b);
  check(d.corners.every((p) => Math.abs(p[2] - 10.01) < 1e-6), "drawn on the face (z = 10, lifted 0.01)");
  await shot(page, "06a-on-face.png");

  if (process.env.SC_CONTROL_NO_FOLLOW === "1") {
    // CONTROL: no re-find of the face after a build. The follow check below
    // must then FAIL, or it would pass on something other than the follow.
    await page.evaluate(() => { window.__sindri.canvasTool.refreshFacePlanes = async () => {}; });
  }
  const undoDepth = () => page.evaluate(() => window.__sindri.store.undoStack.length);
  const depthBefore = await undoDepth();
  await settleAfter(page, () => page.evaluate(() => window.__sindri.store.updateFeature("f2", { distance: 25 })));
  const followed = await page.waitForFunction((id) => {
    const e = window.__sindri.canvasTool.layer.drawn.get(id);
    const p = e?.mesh.geometry.getAttribute("position");
    return !!p && [0, 1, 2, 3].every((i) => Math.abs(p.getZ(i) - 25.01) < 1e-4);
  }, b, { timeout: 30000 }).then(() => true, () => false);
  d = await drawn(page, b);
  check(followed, "the box grew to 25 mm and the canvas went up with its face", `z = ${d.corners.map((p) => p[2].toFixed(3)).join(", ")}`);
  await page.waitForFunction((id) => Math.abs(window.__sindri.store.canvas(id).plane.origin[2] - 25) < 1e-6, b, { timeout: 10000 }).catch(() => {});
  const cached = await page.evaluate((id) => window.__sindri.store.canvas(id).plane.origin[2], b);
  check(Math.abs(cached - 25) < 1e-6, "where the face was found is written into the canvas's saved plane (a reopen draws it there)", cached);
  check((await undoDepth()) === depthBefore + 1, "and that write is not an undo step (only the extrude change is)");
  check(await page.evaluate(() => window.__sindri.store.canUndo), "(the extrude change is an undo step of its own)");
  await page.waitForTimeout(500);
  await shot(page, "06b-face-followed.png");

  // --- C. the face goes away: the canvas stays put and says so ---------------
  const row = page.locator(`#browser [data-row-kind="canvas"][data-row-id="${b}"]`);
  const rowState = () => row.evaluate((el) => ({ warn: el.classList.contains("warn"), title: el.title }));
  check(!(await rowState()).warn, "while the face is found, the canvas row is not flagged");
  // suppress the extrude: the box, and the face, are gone
  await page.evaluate(() => window.__sindri.store.toggleSuppress("f2"));
  const flagged = await page.waitForFunction((id) => {
    const el = document.querySelector(`#browser [data-row-kind="canvas"][data-row-id="${id}"]`);
    return !!el && el.classList.contains("warn");
  }, b, { timeout: 60000 }).then(() => true, () => false);
  let st = await rowState();
  check(flagged && /not found/.test(st.title), "face gone: the canvas row turns amber and says why", st.title.slice(0, 70));
  d = await drawn(page, b);
  check(d.corners.every((p) => Math.abs(p[2] - 25.01) < 1e-4), "and the canvas stays at its last placement (z 25)", d.corners.map((p) => p[2].toFixed(3)).join(", "));
  check(await page.evaluate((id) => window.__sindri.canvases().find((c) => c.id === id).faceLost === true, b), "__sindri.canvases() reports faceLost");
  await shot(page, "06c-face-lost.png");
  // bring the box back: the flag clears
  await page.evaluate(() => window.__sindri.store.toggleSuppress("f2"));
  const cleared = await page.waitForFunction((id) => {
    const el = document.querySelector(`#browser [data-row-kind="canvas"][data-row-id="${id}"]`);
    return !!el && !el.classList.contains("warn") && (window.__sindri.viewport.model?.bodies.length ?? 0) === 1;
  }, b, { timeout: 60000 }).then(() => true, () => false);
  st = await rowState();
  check(cleared && !/not found/.test(st.title), "face back: the flag clears", st.title.slice(0, 50));
  d = await drawn(page, b);
  check(d.corners.every((p) => Math.abs(p[2] - 25.01) < 1e-4), "and the canvas is on the face again", d.corners.map((p) => p[2].toFixed(3)).join(", "));

  // --- D. on a side wall the picture stands upright --------------------------
  await page.evaluate(() => window.__sindri.viewport.setStandardView("front"));
  await page.waitForTimeout(1500);
  const side = await insertCanvasAt(page, [10, -20, 12], { keepOpen: true });
  const sc = await page.evaluate((id) => window.__sindri.canvases().find((c) => c.id === id), side);
  const up = [0, 1, 2].map((k) => sc.corners.tl[k] - sc.corners.bl[k]);
  const ul = Math.hypot(...up);
  check(Math.abs(sc.plane.normal[1] + 1) < 1e-6, "the second canvas is on the -Y wall", JSON.stringify(sc.plane.normal));
  check(Math.abs(up[2] / ul - 1) < 1e-6, "and stands upright: the picture's left edge runs straight up (+Z)", `up = ${up.map((v) => (v / ul).toFixed(3)).join(", ")}, rotation ${sc.rotation}`);
  // while its editor is open, double-clicking the OTHER canvas does not drop this draft
  await page.locator(`#browser [data-row-kind="canvas"][data-row-id="${b}"]`).dblclick();
  await page.waitForTimeout(200);
  const still = await page.evaluate(() => ({ id: window.__sindri.canvasTool.editingId, prompt: document.getElementById("prompt")?.textContent ?? "" }));
  check(still.id === side && /Finish or cancel/.test(still.prompt), "editing one canvas, double-clicking another is refused and says why", still.prompt);
  await page.locator('[data-panel="canvas"] [data-panel-action="ok"]').click();
  await page.waitForFunction(() => !window.__sindri.canvasTool.active, null, { timeout: 5000 });
  await shot(page, "06d-upright-on-wall.png");

  await browser.close();
  console.log(fails ? `\n${fails} check(s) FAILED` : "\nall checks passed");
  process.exit(fails ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(2);
});
