// Canvas (a reference image on a plane), driven through the real UI in a real
// browser, with the EFFECT measured: where the picture is drawn, in world mm
// and in screen pixels, and what the saved file holds.
//
//   1. Insert > Canvas from the ribbon, click the XY plane, choose a test PNG
//      through the file chooser.
//   2. Calibrate: click the two red dots on the picture, type "40*2" (80 mm).
//      The dots are 50% of the picture's width apart, so the picture must come
//      out 160 mm wide. Measured two ways: the drawn quad's world corners, and
//      the red dots found in a SCREENSHOT, converted to mm through the camera.
//      NEGATIVE CONTROL: the same pixel measurement before calibrating must
//      fail the check (the dots are then 50 mm apart, not 80).
//   3. Drag the picture: it moves (the control that makes step 4 mean something).
//   4. Lock it, drag again: nothing moves, in the document or on screen.
//   5. Save (Ctrl+S, the browser's download), open the file in a fresh tab
//      (Ctrl+O): the canvas is back at the same transform, image and all, and
//      the dots are still 80 mm apart on screen.
//   Throughout: no canvas action starts a rebuild.
//
// Usage, from the repo root, with vite and a sidecar on side ports:
//   SC_TOKEN=<token> SC_URL=http://localhost:5191 node e2e/canvas_e2e.cjs
// SC_OUT is where screenshots and the saved file go (default /tmp/canvas-e2e).
// SC_SKIP_CALIBRATION=1 runs the whole thing WITHOUT calibrating: every
// calibration check must then FAIL (the run-level negative control).
const { chromium } = require("playwright-core");
const { guardPage } = require("./lib/page_guard.cjs");
const fs = require("fs");
const path = require("path");

const TOKEN = process.env.SC_TOKEN;
if (!TOKEN) { console.error("set SC_TOKEN"); process.exit(1); }
const URL = process.env.SC_URL || "http://localhost:5173";
const OUT = process.env.SC_OUT || "/tmp/canvas-e2e";
const SKIP_CAL = process.env.SC_SKIP_CALIBRATION === "1";
fs.mkdirSync(OUT, { recursive: true });

const W = 1400, H = 900;
let fails = 0;
const check = (ok, label, extra) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra !== undefined ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

// --- the test picture: 400 x 200, white, with two red dots 200 px apart ------
// (e2e/lib/canvas_kit.cjs makes it: dots at pixel (100, 60) and (300, 60),
// image coords u = -0.25 and +0.25, v = +0.2, and a blue block top-left.)
const { testPng, IMG_W, IMG_H, DOTS } = require("./lib/canvas_kit.cjs");
const PNG_PATH = path.join(OUT, "canvas-test.png");
fs.writeFileSync(PNG_PATH, testPng());

// image coords of the dots, as the canvas math reads them
const DOT_UV = DOTS.map(([x, y]) => [x / IMG_W - 0.5, 0.5 - y / IMG_H]);
const CAL_MM = 80;
const EXPECT_WIDTH = CAL_MM / (DOT_UV[1][0] - DOT_UV[0][0]); // 160
/** The calibration oracle, used on BOTH sides of the control. */
const calibrationHolds = (mm, tol) => Math.abs(mm - CAL_MM) <= tol;

// --- page helpers (all reads go through what is DRAWN) -----------------------
async function boot(page) {
  await page.goto(`${URL}/?token=${encodeURIComponent(TOKEN)}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!window.__sindri, null, { timeout: 60000 });
  // the welcome screen holds a modal on every fresh load: close it, idempotently
  for (let i = 0; i < 10; i++) {
    const open = await page.evaluate(() => window.__sindri.busyWhy().choice);
    if (!open) break;
    const close = await page.$(".modal-close");
    if (close) await close.click(); else await page.keyboard.press("Escape");
    await page.waitForTimeout(250);
  }
  const busy = await page.evaluate(() => Object.entries(window.__sindri.busyWhy()).filter(([, v]) => v).map(([k]) => k));
  check(busy.length === 0, "precondition: nothing holds the app", busy.join(",") || "clean");
  await page.evaluate(() => {
    window.__buildStarts = 0;
    window.__sindri.store.onBuild((s) => { if (s.building) window.__buildStarts++; });
  });
}

/** World corners of the drawn quad for canvas `id` (TL, TR, BR, BL), and whether
 *  it has its image as a texture. */
const drawn = (page, id) => page.evaluate((id) => {
  const e = window.__sindri.canvasTool.layer.drawn.get(id);
  if (!e) return null;
  const p = e.mesh.geometry.getAttribute("position");
  const corners = [0, 1, 2, 3].map((i) => [p.getX(i), p.getY(i), p.getZ(i)]);
  return { corners, textured: !!e.mesh.material.map, visible: e.mesh.visible, opacity: e.mesh.material.opacity };
}, id);

/** World point of image coords (u, v) on the drawn quad (bilinear on its corners). */
function worldAt(corners, u, v) {
  const [tl, tr, , bl] = corners;
  const a = u + 0.5, b = 0.5 - v;
  return [0, 1, 2].map((k) => tl[k] + a * (tr[k] - tl[k]) + b * (bl[k] - tl[k]));
}
const dist3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

const toScreen = (page, w) => page.evaluate((w) => {
  const vp = window.__sindri.viewport;
  const v = vp.scene.scene.position.clone().set(w[0], w[1], w[2]);
  return vp.projectToScreen(v);
}, w);

async function shot(page, name) {
  for (let i = 0; ; i++) {
    try {
      const buf = await page.screenshot({ type: "png" });
      if (name) fs.writeFileSync(path.join(OUT, name), buf);
      return buf.toString("base64");
    } catch (e) {
      if (i >= 3) throw e;
      await page.waitForTimeout(800);
    }
  }
}

/** The red dots as they are RENDERED: screenshot, find red pixels inside the
 *  canvas's projected quad, split them left/right, and turn the distance
 *  between the two centroids into mm through the camera (px per mm measured
 *  along the quad's own top edge). */
async function measureDotsMm(page, id, name) {
  const framed = await frameCanvas(page, id);
  if (!framed) console.log("  (warning: could not get the whole picture into view)");
  await page.waitForTimeout(400);
  const d = await drawn(page, id);
  const sc = [];
  for (const c of d.corners) sc.push(await toScreen(page, c));
  const widthMm = dist3(d.corners[0], d.corners[1]);
  const pxPerMm = Math.hypot(sc[1].x - sc[0].x, sc[1].y - sc[0].y) / widthMm;
  const b64 = await shot(page, name);
  const found = await page.evaluate(async ([b64, sc]) => {
    const blob = await (await fetch("data:image/png;base64," + b64)).blob();
    const bm = await createImageBitmap(blob);
    const cv = new OffscreenCanvas(bm.width, bm.height);
    const g = cv.getContext("2d");
    g.drawImage(bm, 0, 0);
    const px = g.getImageData(0, 0, bm.width, bm.height).data;
    const vpEl = window.__sindri.viewport.domElement;
    // inside the quad (convex): same side of all four edges, 3 px in
    const inside = (x, y) => {
      let sign = 0;
      for (let i = 0; i < 4; i++) {
        const a = sc[i], b = sc[(i + 1) % 4];
        const cross = (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x);
        const len = Math.hypot(b.x - a.x, b.y - a.y);
        if (Math.abs(cross / len) < 3) return false;
        const s = Math.sign(cross);
        if (sign && s !== sign) return false;
        sign = s;
      }
      return true;
    };
    const xs = sc.map((p) => p.x), ys = sc.map((p) => p.y);
    const midX = (Math.min(...xs) + Math.max(...xs)) / 2;
    const acc = [[0, 0, 0], [0, 0, 0]];
    for (let y = Math.max(0, Math.floor(Math.min(...ys))); y < Math.min(bm.height, Math.ceil(Math.max(...ys))); y++) {
      for (let x = Math.max(0, Math.floor(Math.min(...xs))); x < Math.min(bm.width, Math.ceil(Math.max(...xs))); x++) {
        const i = (y * bm.width + x) * 4;
        const r = px[i], gg = px[i + 1], b = px[i + 2];
        if (!(r > 120 && r - gg > 80 && r - b > 80)) continue;
        if (!inside(x, y)) continue;
        // only pixels where the 3D view itself is on top: a panel or a button
        // over the picture (the accent-coloured OK) is not the picture
        if (document.elementFromPoint(x + 0.5, y + 0.5) !== vpEl) continue;
        const k = x < midX ? 0 : 1;
        acc[k][0] += x; acc[k][1] += y; acc[k][2]++;
      }
    }
    return acc.map(([sx, sy, n]) => (n ? { x: sx / n, y: sy / n, n } : null));
  }, [b64, sc]);
  if (!found[0] || !found[1]) return { mm: NaN, found, pxPerMm };
  // a dot half under a panel or off the edge would pull its centroid: refuse
  // to measure rather than measure that
  if (Math.min(found[0].n, found[1].n) < 0.8 * Math.max(found[0].n, found[1].n)) return { mm: NaN, found, pxPerMm };
  const px = Math.hypot(found[1].x - found[0].x, found[1].y - found[0].y);
  return { mm: px / pxPerMm, found, pxPerMm };
}

/** Zoom out (the mouse wheel, as a user would) until the whole picture is in
 *  the 3D view and not under any panel. */
async function frameCanvas(page, id) {
  for (let i = 0; i < 25; i++) {
    const d = await drawn(page, id);
    const pts = [];
    for (const c of d.corners) pts.push(await toScreen(page, c));
    const clear = await page.evaluate((pts) => {
      const vp = window.__sindri.viewport.domElement;
      return pts.every((p) => document.elementFromPoint(p.x, p.y) === vp
        && document.elementFromPoint(p.x + (p.x > 700 ? 40 : -40), p.y) === vp);
    }, pts);
    if (clear) return true;
    const box = await page.locator("#viewport").boundingBox();
    await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.5);
    await page.mouse.wheel(0, 240);
    await page.waitForTimeout(250);
  }
  return false;
}

const panel = (page) => page.locator('[data-panel="canvas"]');
/** A panel control by its stable handle: a button row's button, or OK/Cancel. */
async function panelButton(page, which) {
  if (which === "ok" || which === "cancel") await panel(page).locator(`[data-panel-action="${which}"]`).click();
  else await panel(page).locator(`[data-row="${which}"] button`).click();
}
async function editFromTree(page, id) {
  await page.locator(`#browser [data-row-kind="canvas"][data-row-id="${id}"]`).dblclick();
  await page.waitForFunction(() => window.__sindri.canvasTool.active, null, { timeout: 5000 });
}
async function dragOnCanvas(page, from, dx, dy) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(from.x + (dx * i) / 8, from.y + (dy * i) / 8);
  await page.mouse.up();
  await page.waitForTimeout(200);
}

(async () => {
  const executablePath = process.env.SC_CHROME || "/usr/bin/chromium";
  const browser = await chromium.launch({
    ...(fs.existsSync(executablePath) ? { executablePath } : {}),
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"],
  });
  const context = await browser.newContext({ viewport: { width: W, height: H }, acceptDownloads: true });
  const page = await context.newPage();
  guardPage(page);
  await boot(page);
  await page.evaluate(() => window.__sindri.viewport.setStandardView("top"));
  await page.waitForTimeout(1200);

  // --- 1. insert ------------------------------------------------------------
  check(await page.evaluate(() => window.__sindri.store.canvases.length === 0), "starts with no canvas");
  // the ribbon button, or the same tool from the More overflow when the window
  // is too narrow for the Insert group (it folds first)
  const clickInsert = async () => {
    const btn = page.locator('#ribbon [data-action="insert-canvas"]').first();
    if (await btn.isVisible()) await btn.click();
    else {
      await page.locator("#ribbon .ribbon-overflow:not(.hidden)").first().click();
      await page.locator('.ribbon-overflow-popup [data-action="insert-canvas"]').click();
    }
  };
  // click the XY plane quad, 10 mm off the origin (top view: XY faces the camera)
  const onXY = await toScreen(page, [10, 10, 0]);
  const pickXY = async () => {
    await clickInsert();
    await page.waitForFunction(() => window.__sindri.busyWhy().planePick, null, { timeout: 5000 });
    await page.mouse.click(onXY.x, onXY.y);
    // the browser build's image input: armed once the plane is picked, and a
    // file set on it is the pick (what DOM.setFileInputFiles does over CDP)
    await page.waitForSelector('#canvas-image-input[data-armed="true"]', { state: "attached", timeout: 10000 });
  };

  // Cancel right after Insert leaves nothing behind: no canvas, no undo step
  await pickXY();
  await page.setInputFiles("#canvas-image-input", PNG_PATH);
  await page.waitForFunction(() => window.__sindri.canvasTool.active, null, { timeout: 10000 });
  await panelButton(page, "cancel");
  const afterCancel = await page.evaluate(() => ({ n: window.__sindri.store.canvases.length, undo: window.__sindri.store.canUndo, open: window.__sindri.canvasTool.active }));
  check(afterCancel.n === 0 && !afterCancel.undo && !afterCancel.open, "Cancel right after Insert leaves no canvas and no undo step", JSON.stringify(afterCancel));

  // While a pick waits for its image, a second Insert is refused, with a reason
  await pickXY();
  await clickInsert();
  await page.waitForTimeout(200);
  const refused = await page.evaluate(() => ({ pick: window.__sindri.busyWhy().planePick, prompt: document.getElementById("prompt")?.textContent ?? "",
    armed: document.getElementById("canvas-image-input")?.dataset.armed }));
  check(!refused.pick && refused.armed === "true" && /open dialog first/.test(refused.prompt),
    "a second Insert while the image is being chosen is refused, and the first pick still waits", refused.prompt);
  await page.setInputFiles("#canvas-image-input", PNG_PATH);
  await page.waitForFunction(() => window.__sindri.store.canvases.length === 1 && window.__sindri.canvasTool.active, null, { timeout: 10000 });
  const c0 = await page.evaluate(() => window.__sindri.store.canvases[0]);
  const id = c0.id;
  check(c0.plane === "XY" && !c0.face && !c0.planeId, "the canvas is on XY", JSON.stringify(c0.plane));
  check(Math.abs(c0.x - 10) < 0.05 && Math.abs(c0.y - 10) < 0.05, "centred where the plane was clicked, not at 0,0", `${c0.x.toFixed(3)}, ${c0.y.toFixed(3)}`);
  const xField = await panel(page).locator('[data-row="x"] input').inputValue();
  check(Math.abs(parseFloat(xField) - 10) < 0.05, "and the X offset field shows that offset", xField);
  check(c0.image.width === IMG_W && c0.image.height === IMG_H && c0.image.ext === "png", "the image's size and type were read from its bytes",
    `${c0.image.width}x${c0.image.height} ${c0.image.ext}`);
  check(/^[0-9a-f]{64}$/.test(c0.image.hash), "the document holds the image's sha256, not the image", c0.image.hash.slice(0, 12));
  check(c0.name === "canvas-test", "named after the file", c0.name);
  check(Math.abs(c0.opacity - 0.5) < 1e-9, "opacity starts at 50%", c0.opacity);
  await page.waitForFunction((id) => !!window.__sindri.canvasTool.layer.drawn.get(id)?.mesh.material.map, id, { timeout: 10000 });
  let d = await drawn(page, id);
  const w0 = dist3(d.corners[0], d.corners[1]);
  const h0 = dist3(d.corners[1], d.corners[2]);
  // the drawn vertices are float32: about 4e-6 mm of rounding at this distance from the origin
  check(Math.abs(w0 - c0.width) < 1e-4 && Math.abs(h0 - c0.width / 2) < 1e-4, "drawn at its width, aspect kept", `${w0.toFixed(3)} x ${h0.toFixed(3)} mm`);
  check(d.corners.every((p) => Math.abs(p[2] - 0.01) < 1e-9), "lying on XY (lifted 0.01 mm)");
  await shot(page, "01-inserted.png");

  // full opacity for the pixel measurement (the slider, as a user moves it)
  await panel(page).locator('[data-row="opacity"] input').evaluate((el) => {
    el.value = "100";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });

  // --- 2. calibrate (with its negative control first) -------------------------
  const before = await measureDotsMm(page, id, "02a-before-calibration.png");
  check(!calibrationHolds(before.mm, 2),
    "NEGATIVE CONTROL: before calibrating, the rendered dots fail the 80 mm check", `${before.mm.toFixed(2)} mm apart`);
  check(Math.abs(before.mm - c0.width * 0.5) < 2, "  (they are half the default width apart, as drawn)", `${before.mm.toFixed(2)} mm`);

  d = await drawn(page, id);
  const dot1Before = worldAt(d.corners, ...DOT_UV[0]);
  if (!SKIP_CAL) {
    await panelButton(page, "calibrate");
    for (const [px, py] of DOTS) {
      // the debug surface's own pixel -> screen helper, cross-checked against the drawn quad
      const s = await page.evaluate(([id, px, py]) => window.__sindri.canvasPixelToScreen(id, px, py), [id, px, py]);
      const viaQuad = await toScreen(page, worldAt(d.corners, px / IMG_W - 0.5, 0.5 - py / IMG_H));
      if (Math.hypot(s.x - viaQuad.x, s.y - viaQuad.y) > 0.5) check(false, "canvasPixelToScreen agrees with the drawn quad", `${JSON.stringify(s)} vs ${JSON.stringify(viaQuad)}`);
      await page.mouse.click(s.x, s.y);
      await page.waitForTimeout(150);
    }
    const dist = panel(page).locator('[data-row="calDistance"] input');
    await dist.fill("40*2"); // an expression, read the way every dimension box reads one
    await dist.press("Enter");
    await page.waitForTimeout(300);
  }
  d = await drawn(page, id);
  const w1 = dist3(d.corners[0], d.corners[1]);
  check(Math.abs(w1 - EXPECT_WIDTH) < 1e-3, "the drawn picture is as wide as the calibration implies", `${w1.toFixed(4)} mm (expect ${EXPECT_WIDTH})`);
  const dot1After = worldAt(d.corners, ...DOT_UV[0]);
  // about the CLICKED point, which is a hair off the dot's centre: the dot moves by that hair times 0.6
  check(dist3(dot1After, dot1Before) < 1e-3, "it scaled about the FIRST point (that dot did not move)", `${dist3(dot1After, dot1Before).toExponential(2)} mm`);
  const after = await measureDotsMm(page, id, "02b-calibrated.png");
  check(calibrationHolds(after.mm, 2), "the RENDERED dots are 80 mm apart", `${after.mm.toFixed(2)} mm (${after.found.map((f) => f?.n).join("+")} red px)`);
  await panelButton(page, "ok");
  await page.waitForFunction(() => !window.__sindri.canvasTool.active, null, { timeout: 5000 });
  let saved = await page.evaluate((id) => window.__sindri.store.canvas(id), id);
  // the clicks land where the mouse put them, a hair off the dot centres, so
  // the document's width is the implied 160 to within that hair
  check(Math.abs(saved.width - EXPECT_WIDTH) < 1e-3 && saved.opacity === 1, "OK wrote the calibration and opacity into the document", `width ${saved.width}`);

  // --- 3. drag moves it (the control for the lock) ----------------------------
  await editFromTree(page, id);
  d = await drawn(page, id);
  const centreS = await toScreen(page, worldAt(d.corners, 0.1, -0.1));
  const pxmm = after.pxPerMm || before.pxPerMm;
  await dragOnCanvas(page, centreS, 60, 30);
  const moved = await page.evaluate((id) => window.__sindri.canvasTool.current(id), id);
  const dxmm = moved.x - saved.x, dymm = moved.y - saved.y;
  check(Math.abs(dxmm - 60 / pxmm) < 1 && Math.abs(dymm + 30 / pxmm) < 1,
    "CONTROL: unlocked, a drag moves the picture by the drag", `dx ${dxmm.toFixed(2)} dy ${dymm.toFixed(2)} mm (expect ${(60 / pxmm).toFixed(2)}, ${(-30 / pxmm).toFixed(2)})`);
  // Ctrl+Z in the editor puts the draft back and stays in the editor: it does
  // not undo the step before (the calibration, or the insert itself)
  await page.keyboard.press("Control+z");
  await page.waitForTimeout(200);
  const afterUndo = await page.evaluate((id) => ({ c: window.__sindri.canvasTool.current(id), open: window.__sindri.canvasTool.active, n: window.__sindri.store.canvases.length }), id);
  check(afterUndo.open && afterUndo.n === 1 && afterUndo.c.x === saved.x && afterUndo.c.y === saved.y && Math.abs(afterUndo.c.width - saved.width) < 1e-9,
    "Ctrl+Z in the editor undoes the drag and nothing more", `x ${afterUndo.c.x.toFixed(2)} open=${afterUndo.open} canvases=${afterUndo.n}`);
  await dragOnCanvas(page, centreS, 60, 30); // the drag again, for the steps below
  await panelButton(page, "ok");
  await page.waitForFunction(() => !window.__sindri.canvasTool.active, null, { timeout: 5000 });

  // --- 4. lock, then a drag does nothing -------------------------------------
  await editFromTree(page, id);
  await panel(page).locator('[data-row="lock"] [data-value="locked"]').click();
  await panelButton(page, "ok");
  await page.waitForFunction(() => !window.__sindri.canvasTool.active, null, { timeout: 5000 });
  saved = await page.evaluate((id) => window.__sindri.store.canvas(id), id);
  check(saved.locked === true, "Lock is saved on the canvas");
  const dbg = await page.evaluate(() => window.__sindri.canvases());
  const dc = (await drawn(page, id)).corners;
  check(dbg.length === 1 && dbg[0].locked === true && dbg[0].opacity === 1 && dbg[0].plane.normal[2] === 1
    && ["tl", "tr", "br", "bl"].every((k, i) => dist3(dbg[0].corners[k], dc[i]) < 1e-4),
    "__sindri.canvases() reports locked, opacity, plane and the drawn corners");
  await editFromTree(page, id);
  const xDisabled = await panel(page).locator('[data-row="x"] input').isDisabled();
  check(xDisabled, "locked: the X offset field cannot be typed into");
  d = await drawn(page, id);
  const lockedStart = d.corners;
  const grab = await toScreen(page, worldAt(d.corners, 0.1, -0.1));
  await dragOnCanvas(page, grab, 60, 30);
  const draft = await page.evaluate((id) => window.__sindri.canvasTool.current(id), id);
  check(draft.x === saved.x && draft.y === saved.y, "locked: a drag leaves the canvas where it was", `x ${draft.x} y ${draft.y}`);
  d = await drawn(page, id);
  check(d.corners.every((p, i) => dist3(p, lockedStart[i]) < 1e-9), "locked: and the drawn picture did not move");
  await shot(page, "03-locked-after-drag.png");
  await panelButton(page, "cancel");
  await page.waitForFunction(() => !window.__sindri.canvasTool.active, null, { timeout: 5000 });

  const starts = await page.evaluate(() => window.__buildStarts);
  check(starts === 0, "no canvas action started a rebuild", `${starts} rebuilds`);

  // --- 5. save and reopen ------------------------------------------------------
  saved = await page.evaluate((id) => window.__sindri.store.canvas(id), id);
  const cornersSaved = (await drawn(page, id)).corners;
  await page.locator("#viewport").click({ position: { x: 5, y: H - 200 } }).catch(() => {});
  const dl = page.waitForEvent("download", { timeout: 10000 });
  await page.keyboard.press("Control+s");
  const file = path.join(OUT, "saved.sindri");
  await (await dl).saveAs(file);
  const text = fs.readFileSync(file, "utf8");
  const json = JSON.parse(text);
  check(JSON.stringify(json.canvases?.[0]) === JSON.stringify(saved), "the saved file holds the canvas exactly as it is");
  check(json.version === 10, "saved as format v10", json.version);
  check(text.length < 20000 && !text.includes("iVBOR"), "and not the image bytes", `${text.length} bytes`);

  const page2 = await context.newPage();
  guardPage(page2);
  await boot(page2);
  await page2.evaluate(() => window.__sindri.viewport.setStandardView("top"));
  await page2.waitForTimeout(1200);
  const chooser2 = page2.waitForEvent("filechooser", { timeout: 10000 });
  await page2.locator("#viewport").click({ position: { x: 5, y: H - 200 } }).catch(() => {});
  await page2.keyboard.press("Control+o");
  (await chooser2).setFiles(file);
  await page2.waitForFunction(() => window.__sindri.store.canvases.length === 1, null, { timeout: 10000 });
  await page2.waitForFunction((id) => !!window.__sindri.canvasTool.layer.drawn.get(id)?.mesh.material.map, id, { timeout: 10000 });
  const reopened = await page2.evaluate((id) => window.__sindri.store.canvas(id), id);
  check(JSON.stringify(reopened) === JSON.stringify(saved), "reopened: the same canvas, same transform", `x ${reopened.x.toFixed(3)} y ${reopened.y.toFixed(3)} w ${reopened.width}`);
  const d2 = await drawn(page2, id);
  check(d2.textured, "reopened: the image is back (from this browser's image store)");
  check(d2.corners.every((p, i) => dist3(p, cornersSaved[i]) < 1e-9), "reopened: drawn at exactly the same place");
  const again = await measureDotsMm(page2, id, "04-reopened.png");
  check(calibrationHolds(again.mm, 2), "reopened: the rendered dots are still 80 mm apart", `${again.mm.toFixed(2)} mm`);

  await browser.close();
  console.log(fails ? `\n${fails} check(s) FAILED` : "\nall checks passed");
  console.log(`screenshots in ${OUT}`);
  process.exit(fails ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(2);
});
