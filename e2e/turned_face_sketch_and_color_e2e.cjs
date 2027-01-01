// Two reports from 2026-12-19, both checked in a real browser.
//
// (1) "When sketching on a body, it needs to be straight on that body, and not
//     the whole model. It's hard to make a square on something when the part is
//     45 degrees off from the sketch." A face sketch took its X axis from world
//     X/Z, so on a body turned 45 degrees the grid and the rectangle tool sat 45
//     degrees off the part. The axis now follows the face's own edges
//     (alignPlaneToFaceEdges). Checked through BOTH routes into a face sketch
//     (click the face; Sketch with the face already selected), and after a
//     commit + rebuild, since the sidecar re-derives a face sketch's plane from
//     the live face every build.
//
// (2) "When setting color on a body, it doesn't turn the color we've selected
//     until we point at each surface." The selection paint covered the body,
//     and hover-out restored the base colour one face at a time. Picking a
//     colour now deselects the body, and hover-out keeps a selected body lit.
//
// Usage: SC_TOKEN=<token> [SC_URL=...] [SC_CHROME=...] node e2e/turned_face_sketch_and_color_e2e.cjs
const { chromium } = require("playwright-core");
const { guardPage } = require("./lib/page_guard.cjs");

const TOKEN = process.env.SC_TOKEN;
const URL = process.env.SC_URL || "http://localhost:5173";
if (!TOKEN) { console.error("set SC_TOKEN"); process.exit(1); }

let fails = 0;
const check = (ok, label, extra) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

// a centred 40 x 20 x 10 box (top face at z = 5), turned 45 degrees about Z
const TURNED = {
  version: 5, units: "mm", parameters: {},
  features: [
    { id: "b1", type: "box", length: 40, width: 20, height: 10 },
    { id: "m1", type: "move", dx: 0, dy: 0, dz: 0, rx: 0, ry: 0, rz: 45 },
  ],
};
const SQUARE = {
  version: 5, units: "mm", parameters: {},
  features: [{ id: "b1", type: "box", length: 40, width: 20, height: 10 }],
};
const EMPTY = { version: 5, units: "mm", parameters: {}, features: [] };

/** angle of a direction's XY part from world X, folded to [0, 90) degrees */
const fold = (x, y) => {
  const a = (Math.atan2(y, x) * 180) / Math.PI;
  return ((a % 90) + 90) % 90;
};
const near45 = (a) => Math.abs(a - 45) < 1e-3;

(async () => {
  const executablePath = process.env.SC_CHROME || "/usr/bin/chromium";
  const browser = await chromium.launch({
    ...(require("fs").existsSync(executablePath) ? { executablePath } : {}),
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"],
  });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  guardPage(page);
  await page.goto(`${URL}/?token=${TOKEN}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!window.__sindri, null, { timeout: 30000 });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);

  await page.evaluate(() => {
    window.__settles = 0;
    window.__sindri.store.onBuild((s) => { if (!s.building) window.__settles++; });
  });
  const settle = async (act) => {
    const before = await page.evaluate(() => window.__settles);
    if (act) await act();
    await page.waitForFunction(
      (b) => window.__settles > b && !window.__sindri.store.buildState.building,
      before, { timeout: 120000 },
    ).catch(() => { console.log("  (warning: no rebuild settled within the timeout)"); });
  };
  const load = async (doc) => {
    await settle(() => page.evaluate((d) => window.__sindri.store.loadDocument(d), doc));
    await page.evaluate(() => window.__sindri.viewport.fit?.());
    await page.waitForTimeout(600);
  };
  const screenOf = (w) => page.evaluate((pt) => {
    const s = window.__sindri.viewport.projectToScreen({ x: pt[0], y: pt[1], z: pt[2] });
    return { x: Math.round(s.x), y: Math.round(s.y) };
  }, w);
  const clickAt = async (p) => {
    await page.mouse.move(p.x, p.y);
    await page.mouse.down();
    await page.mouse.up();
    await page.waitForTimeout(700);
  };

  // ===== (1a) click the face ==============================================
  console.log("\n=== (1a) Sketch, then click the top face of a body turned 45 degrees ===");
  await load(EMPTY);
  await load(TURNED);
  const top = await screenOf([-2, -6, 5]); // inside the turned top face, off-centre
  await page.evaluate(() => window.__sindri.handleAction("sketch"));
  await page.waitForTimeout(300);
  await clickAt(top);
  const a = await page.evaluate(() => {
    const p = window.__sindri.sketch.plane;
    return p && { active: window.__sindri.sketch.active, u: [p.u.x, p.u.y, p.u.z], n: [p.n.x, p.n.y, p.n.z], oz: p.origin.z };
  });
  check(!!a && a.active, "the click entered a sketch", JSON.stringify(a));
  if (a) {
    check(Math.abs(Math.abs(a.n[2]) - 1) < 1e-6 && Math.abs(a.oz - 5) < 1e-6, "on the top face", `n=${a.n} z=${a.oz}`);
    check(near45(fold(a.u[0], a.u[1])), "sketch X runs along the turned body's edges",
      `U at ${fold(a.u[0], a.u[1]).toFixed(4)} deg (want 45 mod 90)`);
  }

  // draw a rectangle on the sketch's own axes and commit; the corners must land
  // ON the body's edges direction, i.e. a rectangle square to the part
  if (a && a.active) {
    const corner = (x, y) => page.evaluate(([x, y]) => {
      const s = window.__sindri;
      const p = s.viewport.projectToScreen(s.sketch.plane.to3D(x, y));
      return { x: Math.round(p.x), y: Math.round(p.y) };
    }, [x, y]);
    await clickAt(await corner(-4, -3));
    await clickAt(await corner(4, 3));
    await settle(() => page.evaluate(() => window.__sindri.sketch.finish(true)));
    const stored = await page.evaluate(() => {
      const f = window.__sindri.store.document.features.find((x) => x.type === "sketch");
      return f && { plane: f.plane, face: !!f.face, n: f.entities?.length ?? 0 };
    });
    check(!!stored && typeof stored.plane === "object", "the sketch committed with a face plane", JSON.stringify(stored?.plane));
    if (stored && typeof stored.plane === "object") {
      const [x, y] = stored.plane.xdir;
      check(near45(fold(x, y)), "the stored plane keeps the turned axis", `xdir=${stored.plane.xdir}`);
      check(stored.face, "the sketch is anchored to its face");
    }
    const built = await page.evaluate(() => window.__sindri.store.buildState.result?.errors?.length ?? 0);
    check(built === 0, "the document rebuilds without errors", `errors=${built}`);
  }

  // ===== (1b) Sketch with the face already selected ======================
  console.log("\n=== (1b) select the turned top face, then press Sketch ===");
  await load(EMPTY);
  await load(TURNED);
  await clickAt(await screenOf([-2, -6, 5])); // a plain click selects the face
  const pre = await page.evaluate(() => {
    const r = window.__sindri.viewport.selectedFaceSketchPlane();
    return r && r.plane.xdir;
  });
  check(!!pre, "the selected face gives a sketch plane", JSON.stringify(pre));
  if (pre) check(near45(fold(pre[0], pre[1])), "selected-face route gives the same turned axis",
    `xdir at ${fold(pre[0], pre[1]).toFixed(4)} deg`);

  // ===== (1c) a body square to the world keeps world axes ===============
  console.log("\n=== (1c) a box square to the world keeps its world-based axes ===");
  await load(EMPTY);
  await load(SQUARE);
  const sq = await page.evaluate((p) => window.__sindri.viewport.pickFacePlane(p.x, p.y), await screenOf([-2, -6, 5]));
  check(!!sq && Math.abs(sq.xdir[0] - 1) < 1e-12 && sq.xdir[1] === 0 && sq.xdir[2] === 0,
    "xdir is exactly world +X", JSON.stringify(sq?.xdir));

  // ===== (2) colour on a selected body ==================================
  console.log("\n=== (2) pick a colour for a selected body from the right-click menu ===");
  await load(EMPTY);
  await load(SQUARE);
  const colours = () => page.evaluate(() => {
    const b = window.__sindri.viewport.model.bodies[0];
    const c = b.mesh.geometry.getAttribute("color");
    const seen = new Set();
    for (let v = 0; v < c.count; v++) seen.add([c.getX(v), c.getY(v), c.getZ(v)].map((x) => x.toFixed(4)).join(","));
    return [...seen];
  });
  const base = await colours();
  await page.evaluate(() => window.__sindri.viewport.setSelectedBodies(["body1"]));
  await page.waitForTimeout(200);
  const selected = await colours();
  check(selected.length === 1 && selected[0] !== base[0], "the selected body is painted the selection colour", JSON.stringify(selected));

  // hover across the selected body: it must stay lit (no per-face restore)
  for (const w of [[-2, -6, 5], [20, 0, 0], [0, -10, 0], [-20, 0, 0]]) {
    const p = await screenOf(w);
    await page.mouse.move(p.x, p.y);
    await page.waitForTimeout(150);
  }
  await page.mouse.move(5, 450); // off the model
  await page.waitForTimeout(200);
  const afterHover = await colours();
  check(afterHover.length === 1 && afterHover[0] === selected[0], "hovering a selected body leaves it all lit", JSON.stringify(afterHover));

  // the browser tree's body row: click it (selects the body, as a user does),
  // then its right-click menu > Color
  const row = page.locator(".tree-label", { hasText: /^Box$/ }).first();
  await row.click();
  await page.waitForTimeout(200);
  await row.click({ button: "right" });
  await page.waitForTimeout(400);
  const colorItem = page.locator(".context-menu .ctx-item", { has: page.locator(".ctx-caret") })
    .filter({ hasText: /colou?r/i }).first();
  const haveMenu = (await colorItem.count()) > 0;
  check(haveMenu, "the body menu has a Color entry",
    haveMenu ? "" : JSON.stringify(await page.evaluate(() =>
      [...document.querySelectorAll(".context-menu .ctx-item")].map((e) => e.textContent))));
  if (haveMenu) {
    await colorItem.hover();
    await page.waitForTimeout(300);
    await settle(() => page.locator(".context-menu.submenu .ctx-item").first().click());
    await page.waitForTimeout(300);
    const after = await colours();
    const stillSel = await page.evaluate(() => window.__sindri.viewport.getSelectedBodies());
    check(stillSel.length === 0, "picking a colour deselects the body", JSON.stringify(stillSel));
    check(after.length === 1 && after[0] !== base[0] && after[0] !== selected[0],
      "every face shows the new colour at once, without pointing at any", JSON.stringify(after));
  }

  await browser.close();
  console.log(fails ? `\n${fails} check(s) FAILED` : "\nall checks passed");
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
