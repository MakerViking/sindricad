// The view bar while a sketch is open, and the way up a sketch opens, in a real
// browser.
//
// (1) Fit, ISO, Top, Front, Right, the projection and the Faces buttons and the
//     Home key finished the open sketch, because main.ts sent them past the line
//     that ends a sketch for a modelling command. A view change must leave it
//     open, and Fit must frame what is drawn, which is in no body yet.
// (2) A sketch on XZ, or on a wall, opened from ISO came up turned 180 degrees:
//     the second of SketchMode.enter's two squarings read a camera matrix that
//     no frame had refreshed (src/viewport/sketchViewEntry.test.ts has the sums).
// (3) Drawing still lands under the cursor in perspective, now that the
//     projection button works inside a sketch.
// (4) Front in an XY sketch leaves the plane edge-on. A click there has no place
//     on it, and used to store a point about 1e15 mm away: it must be refused,
//     with a message, and Look At must make drawing work again.
//
// Usage (from the repo root), with vite on 5173 and the sidecar on 8765:
//   SC_TOKEN=<the sidecar token> node e2e/sketch_view_controls_e2e.cjs
// SC_CHROME overrides the browser binary, SC_URL the dev server.
const { chromium } = require("playwright-core");
const { guardPage } = require("./lib/page_guard.cjs");

const TOKEN = process.env.SC_TOKEN;
if (!TOKEN) { console.error("set SC_TOKEN"); process.exit(1); }

let fails = 0;
const check = (ok, label, extra) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

// centred: the front face is at y = -20, the top at z = 15
const BOX = {
  version: 5, units: "mm", parameters: {},
  features: [{ id: "b1", type: "box", length: 60, width: 40, height: 30 }],
};

(async () => {
  const executablePath = process.env.SC_CHROME || "/usr/bin/chromium";
  const browser = await chromium.launch({
    ...(require("fs").existsSync(executablePath) ? { executablePath } : {}),
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"],
  });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  guardPage(page);
  const q = new URLSearchParams({ token: TOKEN });
  await page.goto(`${process.env.SC_URL || "http://localhost:5173"}/?${q}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!window.__sindri, null, { timeout: 30000 });
  await page.keyboard.press("Escape"); // the welcome modal is part of toolBusy()
  await page.waitForFunction(
    () => document.getElementById("status")?.className.includes("connected"), null, { timeout: 60000 });

  /** Until the camera has stopped: the standard views and Fit ease in. */
  const still = async () => {
    const pose = () => page.evaluate(() => {
      const c = window.__sindri.viewport.rig.active;
      return [...c.position.toArray(), ...c.quaternion.toArray(), c.zoom].map((x) => x.toFixed(3)).join();
    });
    let last = "", same = 0;
    for (let i = 0; i < 80 && same < 3; i++) {
      await page.waitForTimeout(120);
      const now = await pose();
      same = now === last ? same + 1 : 0;
      last = now;
    }
  };
  const up = () => page.evaluate(() => {
    const c = window.__sindri.viewport.rig.active;
    c.updateMatrixWorld();
    return [...c.matrixWorld.elements].slice(4, 7).map((x) => Math.round(x * 100) / 100 + 0);
  });
  const state = () => page.evaluate(() => ({
    open: window.__sindri.sketch.active,
    features: window.__sindri.store.document.features.length,
    ortho: window.__sindri.viewport.rig.isOrtho(),
    proj: document.getElementById("proj").textContent,
  }));
  /** plane coordinates of the open sketch -> client pixel */
  const at = (x, y) => page.evaluate(([x, y]) => {
    const s = window.__sindri;
    const p = s.viewport.projectToScreen(s.sketch.plane.to3D(x, y));
    return { x: p.x, y: p.y };
  }, [x, y]);
  const click = async (p) => {
    await page.mouse.move(p.x - 3, p.y - 3);
    await page.mouse.move(p.x, p.y);
    await page.waitForTimeout(80);
    await page.mouse.down();
    await page.mouse.up();
    await page.waitForTimeout(200);
  };
  const rects = () => page.evaluate(() => window.__sindri.sketch.entities
    .filter((e) => e.type === "rectangle").map((e) => ({ x: e.x, y: e.y, w: e.width, h: e.height })));
  /** a sketch from a fresh document: `plane` is a base plane, or the world point
   *  of a face to click */
  const open = async (doc, from, plane) => {
    await page.evaluate((d) => { window.__sindri.sketch.cancel(); window.__sindri.store.loadDocument(d); }, doc);
    await page.waitForFunction((n) => {
      const b = window.__sindri.store.buildState;
      return !b.building && (b.result?.bodies ?? []).length === n;
    }, doc.features.length, { timeout: 120000 });
    await page.click(`#viewcontrols [data-view="${from}"]`);
    await still();
    await page.evaluate(() => window.__sindri.handleAction("sketch"));
    await page.waitForTimeout(300);
    if (typeof plane === "string") await page.getByText(plane, { exact: true }).first().click();
    else await click(await page.evaluate(([x, y, z]) => {
      const p = window.__sindri.viewport.projectToScreen({ x, y, z });
      return { x: p.x, y: p.y };
    }, plane));
    await page.waitForFunction(() => window.__sindri.sketch.active, null, { timeout: 15000 });
    await still();
  };
  const EMPTY = { version: 5, units: "mm", parameters: {}, features: [] };
  const button = (b) => () => page.click(b);
  const controls = [
    ["Fit", button("#fit")], ["Top", button('[data-view="top"]')], ["Front", button('[data-view="front"]')],
    ["Right", button('[data-view="right"]')], ["ISO", button('[data-view="iso"]')],
    ["Auto", button("#proj")], ["Faces", button("#selmode")], ["Bodies", button("#selmode")],
    ["Home key", () => page.keyboard.press("Home")], ["F6 key", () => page.keyboard.press("F6")],
    ["? key (shortcut list)", () => page.keyboard.press("?")], ["? again", () => page.keyboard.press("?")],
  ];

  for (const [name, doc, plane] of [["XY plane", EMPTY, "XY plane"], ["front face", BOX, [5, -20, 4]]]) {
    console.log(`\n=== view controls with a sketch open on the ${name} ===`);
    await open(doc, "iso", plane);
    await click(await at(4, 4));
    await click(await at(24, 14));
    await page.keyboard.press("Escape");
    const before = await state();
    check(before.open && (await rects()).length === 1, "a rectangle is drawn in an open sketch");
    for (const [label, press] of controls) {
      await press();
      await still();
      const s = await state();
      check(s.open && s.features === before.features, `${label} leaves it open and commits nothing`, JSON.stringify(s));
      if (!s.open) break;
    }
    check((await rects()).length === 1, "the rectangle is still there");
    // the projection is on Persp after one press: the next leaves it on Ortho, then Auto
    await page.click("#proj"); await page.click("#proj");
    check((await state()).proj === before.proj, "the projection button came back round to where it began");
  }

  console.log("\n=== Fit frames the drawing of an open sketch ===");
  await open(EMPTY, "iso", "XY plane");
  await click(await at(12, 4));
  await click(await at(24, 12));
  await page.keyboard.press("Escape");
  await page.click("#fit");
  await still();
  const r = (await rects())[0];
  const box = await page.evaluate(() => {
    const b = document.querySelector("#viewport canvas, canvas").getBoundingClientRect();
    return { x: b.left + b.width / 2, y: b.top + b.height / 2, h: b.height };
  });
  const c = await at(r.x, r.y), a1 = await at(r.x - r.w / 2, r.y), b1 = await at(r.x + r.w / 2, r.y);
  check(Math.hypot(c.x - box.x, c.y - box.y) < 3, "the rectangle is centred", JSON.stringify({ c, box }));
  check(Math.hypot(a1.x - b1.x, a1.y - b1.y) > box.h / 2, "and it fills the view");

  console.log("\n=== the way up a sketch opens ===");
  // the XY sketch first leaves the ortho camera on a top view, which is what made it wrong
  for (const [name, doc, from, plane, want] of [
    ["XZ from ISO", EMPTY, "iso", "XZ plane", "0,0,1"],
    ["the front face from ISO", BOX, "iso", [5, -20, 4], "0,0,1"],
    ["the top face from ISO", BOX, "iso", [5, 3, 15], "0,1,0"],
  ]) {
    await open(EMPTY, "iso", "XY plane");
    await open(doc, from, plane);
    const u = String(await up());
    check(u === want, `${name} opens upright`, `up = ${u}`);
  }

  console.log("\n=== drawing in perspective lands under the cursor ===");
  for (const [name, doc, plane] of [["XY plane", EMPTY, "XY plane"], ["front face", BOX, [5, -20, 4]]]) {
    await open(doc, "iso", plane);
    await page.click("#proj");
    await still();
    check(!(await state()).ortho, `${name}: the view is in perspective`, (await state()).proj);
    await click(await at(-20, -10));
    await click(await at(-10, 10));
    await page.keyboard.press("Escape");
    const got = (await rects())[0];
    check(got && Math.abs(got.x + 15) < 1e-3 && Math.abs(got.y) < 1e-3 && Math.abs(got.w - 10) < 1e-3 && Math.abs(got.h - 20) < 1e-3,
      `${name}: the rectangle is where it was clicked`, JSON.stringify(got));
    await page.evaluate(() => window.__sindri.sketch.cancel());
    await still();
    check((await state()).proj === "Persp" && !(await state()).ortho, `${name}: and the model view stays in perspective`);
    await page.click("#proj"); await page.click("#proj"); // back to Auto
  }

  console.log("\n=== a sketch turned edge-on takes no clicks ===");
  // The wall only flat: in perspective the camera over the box stands off the
  // wall's plane, so a click there does have a place on it.
  for (const [name, doc, plane, view, modes] of [
    ["XY plane", EMPTY, "XY plane", "front", ["flat", "perspective"]],
    ["front face", BOX, [5, -20, 4], "top", ["flat"]],
  ]) {
    for (const mode of modes) {
      await open(doc, "iso", plane);
      if (mode === "perspective") await page.click("#proj");
      await page.click(`#viewcontrols [data-view="${view}"]`);
      await still();
      const drawn = () => page.evaluate(() => window.__sindri.sketch.entities.filter((e) => !String(e.id).startsWith("__")).length);
      const c0 = await at(0, 0); // on the plane's own line across the screen
      const under = await page.evaluate(({ x, y }) => [x - 60, x + 60].map((px) => document.elementFromPoint(px, y)?.tagName), c0);
      check(String(under) === "CANVAS,CANVAS", `${name}, ${view}, ${mode}: the presses are on the canvas`, JSON.stringify({ c0, under }));
      await page.evaluate(() => window.__sindri.handleAction("line"));
      await click({ x: c0.x - 60, y: c0.y });
      await click({ x: c0.x + 60, y: c0.y });
      const said = await page.evaluate(() => [...document.querySelectorAll(".toast-msg")].map((e) => e.textContent));
      check((await state()).open && (await drawn()) === 0, `${name}, ${view}, ${mode}: nothing is drawn`);
      check(said.filter((m) => m.includes("Look At")).length === 1, "and the refusal is said, once", JSON.stringify(said));
      await page.keyboard.press("Escape");
      await page.evaluate(() => window.__sindri.sketch.lookAt());
      await still();
      await page.evaluate(() => window.__sindri.handleAction("rectangle"));
      await click(await at(-20, -10));
      await click(await at(-10, 10));
      await page.keyboard.press("Escape");
      const r1 = (await rects())[0];
      check(r1 && Math.abs(r1.x + 15) < 1e-3 && Math.abs(r1.y) < 1e-3, "Look At makes it drawable again", JSON.stringify(r1));
      if (mode === "perspective") { await page.click("#proj"); await page.click("#proj"); }
    }
  }

  await browser.close();
  console.log(fails ? `\n${fails} check(s) failed` : "\nall checks passed");
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
