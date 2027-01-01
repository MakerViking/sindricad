// S opens the command palette, in a real browser (GH #77).
//
// The request: "Pressing S opens a small search bar floating near the cursor.
// Typing immediately filters a list of all available tools, features, and
// commands. Pressing Enter executes the top result, or the user can navigate
// the list with the arrow keys." S used to start a sketch in a model and was
// Select inside one; this file checks what replaced both, through real key
// presses on the page, since only a running app has the keymap, the sketch's
// own key handler and the palette all listening at once:
//   (1) S in a model opens the palette at the pointer, and the S itself does
//       not land in the search box;
//   (2) typing filters, the arrows move, Enter runs the top result, and the
//       top result for "sketch" starts a sketch (Sketch lost its key, so this
//       is one of its ways in);
//   (3) S inside a sketch opens the palette too, and Escape there closes the
//       palette without touching the sketch;
//   (4) Select lost its key, so Escape has to get back to it from every
//       drawing tool, with a shape half drawn and with a selection held;
//   (5) Ctrl+K still opens the centred palette.
//
// Usage (from the repo root), with vite and the sidecar running:
//   SC_TOKEN=<the sidecar token> SC_URL=http://localhost:5173 node e2e/s_key_palette_e2e.cjs
// SC_CHROME overrides the browser binary (CI uses /usr/bin/google-chrome).
const { chromium } = require("playwright-core");
const { guardPage } = require("./lib/page_guard.cjs");

const TOKEN = process.env.SC_TOKEN;
if (!TOKEN) { console.error("set SC_TOKEN"); process.exit(1); }

let fails = 0;
const check = (ok, label, extra) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

// The box primitive is CENTRED, so a 40x40x10 box has its top face at z = +5.
const BOX = {
  version: 5, units: "mm", parameters: {},
  features: [{ id: "b1", type: "box", length: 40, width: 40, height: 10 }],
};

(async () => {
  const executablePath = process.env.SC_CHROME || "/usr/bin/chromium";
  const browser = await chromium.launch({
    ...(require("fs").existsSync(executablePath) ? { executablePath } : {}),
    // WebGL2 is MANDATORY: the Viewport constructor throws without it.
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"],
  });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  guardPage(page);

  await page.goto(`${process.env.SC_URL || "http://localhost:5173"}/?token=${TOKEN}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!window.__sindri, null, { timeout: 30000 });
  await page.keyboard.press("Escape"); // the welcome modal is part of toolBusy()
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
  await page.waitForFunction(
    () => document.getElementById("status")?.className.includes("connected"),
    null, { timeout: 60000 },
  ).catch(() => console.log("  (warning: the geometry engine never reported connected)"));
  await settle(() => page.evaluate((d) => window.__sindri.store.loadDocument(d), BOX));
  await page.evaluate(() => window.__sindri.viewport.fit?.());
  await page.waitForTimeout(600);

  const screenOf = (w) => page.evaluate((pt) => {
    const s = window.__sindri.viewport.projectToScreen({ x: pt[0], y: pt[1], z: pt[2] });
    return { x: Math.round(s.x), y: Math.round(s.y) };
  }, w);
  const sketchScreen = (u, v) => page.evaluate(([a, b]) => {
    const s = window.__sindri;
    const p = s.viewport.projectToScreen(s.sketch.plane.to3D(a, b));
    return { x: Math.round(p.x), y: Math.round(p.y) };
  }, [u, v]);
  const clickAt = async (p) => {
    await page.mouse.move(p.x, p.y);
    await page.mouse.down();
    await page.mouse.up();
    await page.waitForTimeout(400);
  };
  /** What the palette shows: open or not, where, what is typed, the rows. */
  const paletteState = () => page.evaluate(() => {
    const bd = document.querySelector(".cmdk-backdrop");
    if (!bd) return { open: false };
    // layout box, not getBoundingClientRect: the card scales in, and a rect
    // read during that animation is a few percent short of where it settles
    const el = bd.querySelector(".cmdk-card");
    const card = { left: el.offsetLeft, top: el.offsetTop, right: el.offsetLeft + el.offsetWidth, bottom: el.offsetTop + el.offsetHeight };
    const input = bd.querySelector(".cmdk-input");
    const rows = [...bd.querySelectorAll(".cmdk-item")];
    return {
      open: true,
      atPointer: bd.classList.contains("cmdk-at-pointer"),
      card: { left: card.left, top: card.top, right: card.right, bottom: card.bottom },
      focused: document.activeElement === input,
      value: input.value,
      labels: rows.map((r) => r.querySelector(".cmdk-label").textContent),
      active: rows.findIndex((r) => r.classList.contains("active")),
    };
  });
  const tool = () => page.evaluate(() => window.__sindri.sketch.tool);
  const sketchActive = () => page.evaluate(() => window.__sindri.sketch.active);

  // ===== (1) S in a model ================================================
  console.log("\n=== S in a model opens the palette at the pointer ===");
  const ptr = { x: 900, y: 300 };
  await page.mouse.move(ptr.x, ptr.y);
  await page.keyboard.press("s");
  await page.waitForTimeout(200);
  let st = await paletteState();
  check(st.open === true, "S opened the command palette");
  check(st.atPointer === true && Math.abs(st.card.left - (ptr.x - 16)) <= 2 && Math.abs(st.card.top - (ptr.y + 12)) <= 2,
    "the card floats at the pointer", JSON.stringify(st.card));
  check(st.card && st.card.right <= 1400 && st.card.bottom <= 900, "and stays on screen");
  check(st.focused === true, "the search box has the focus, so typing goes straight in");
  check(st.value === "", "the S that opened it was not typed into the box", JSON.stringify(st.value));
  check(await sketchActive() === false, "S did not start a sketch");
  const allCount = st.labels.length;
  // and in the corner it stays whole: clamped inside the window, not cut off
  await page.keyboard.press("Escape");
  await page.mouse.move(1380, 880);
  await page.keyboard.press("s");
  await page.waitForTimeout(200);
  const corner = await paletteState();
  check(corner.open && corner.card.right <= 1400 - 8 && corner.card.bottom <= 900 - 8 && corner.card.right - corner.card.left === 380,
    "opened in the bottom-right corner, the whole card is on screen", JSON.stringify(corner.card));
  await page.keyboard.press("Escape");
  await page.mouse.move(ptr.x, ptr.y);
  await page.keyboard.press("s");
  await page.waitForTimeout(200);

  // ===== (2) filter, arrows, Enter =======================================
  console.log("\n=== typing filters, arrows move, Enter runs the top result ===");
  await page.keyboard.type("fil");
  await page.waitForTimeout(150);
  st = await paletteState();
  check(st.labels.length > 0 && st.labels.length < allCount, "typing narrowed the list", `${allCount} -> ${st.labels.length}: ${st.labels.slice(0, 4).join(", ")}`);
  check(st.labels[0] === "Fillet" && st.active === 0, "the top row is Fillet, and it is the one Enter runs", st.labels[0]);
  await page.keyboard.press("ArrowDown");
  st = await paletteState();
  check(st.active === 1, "ArrowDown moves to the next row");
  await page.keyboard.press("ArrowUp");
  st = await paletteState();
  check(st.active === 0, "ArrowUp moves back");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);
  check((await paletteState()).open === false, "Escape closes it");

  // Sketch has no key of its own any more: S, then its name, is one way in.
  await page.mouse.move(ptr.x, ptr.y);
  await page.keyboard.press("s");
  await page.keyboard.type("sketch");
  await page.waitForTimeout(150);
  st = await paletteState();
  check(st.labels[0] === "Sketch", "\"sketch\" puts Sketch on top", st.labels.slice(0, 3).join(", "));
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  check((await paletteState()).open === false, "Enter closed the palette");
  await clickAt(await screenOf([12, 7, 5]));
  check(await sketchActive() === true, "and ran Sketch: a click on the top face entered a sketch");

  // ===== (3) S inside a sketch ===========================================
  console.log("\n=== S inside a sketch opens the palette too ===");
  const toolBefore = await tool();
  await page.mouse.move(ptr.x, ptr.y);
  await page.keyboard.press("s");
  await page.waitForTimeout(200);
  st = await paletteState();
  check(st.open === true && st.value === "", "S opened the palette in the sketch, with nothing typed");
  check(st.labels.includes("Line") && !st.labels.includes("Thread"), "and it lists the sketch's tools, not the model's", st.labels.slice(0, 5).join(", "));
  await page.keyboard.type("finish");
  await page.waitForTimeout(150);
  st = await paletteState();
  check(st.labels[0] === "Finish Sketch", "\"finish\" finds Finish Sketch", st.labels.slice(0, 3).join(", "));
  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);
  check((await paletteState()).open === false && await sketchActive() === true && await tool() === toolBefore,
    "Escape closed the palette and left the sketch and its tool alone", `${toolBefore} -> ${await tool()}`);

  // ===== (4) Escape always gets back to Select ===========================
  console.log("\n=== Escape gets back to Select from every drawing tool ===");
  /** Escape until the tool is Select, at most 4 presses; returns the count. */
  const escapesToSelect = async () => {
    for (let i = 1; i <= 4; i++) {
      await page.keyboard.press("Escape");
      await page.waitForTimeout(120);
      if (await tool() === "select") return i;
    }
    return -1;
  };
  // a rectangle to select and to draw near
  await page.keyboard.press("r");
  await clickAt(await sketchScreen(-8, -8));
  await clickAt(await sketchScreen(8, 8));
  for (const k of ["l", "r", "c", "a", "t", "o", "p"]) {
    await page.mouse.move(ptr.x, ptr.y);
    await page.keyboard.press(k);
    await page.waitForTimeout(120);
    const armed = await tool();
    const n = await escapesToSelect();
    check(n > 0, `from ${armed} (${k.toUpperCase()}), armed and idle`, `${n} press(es)`);
  }
  // a shape half drawn: the first press drops it, a later one reaches Select
  for (const k of ["l", "r", "c"]) {
    await page.keyboard.press(k);
    await clickAt(await sketchScreen(-14, 12));
    await page.mouse.move((await sketchScreen(-4, 16)).x, (await sketchScreen(-4, 16)).y);
    await page.waitForTimeout(120);
    const n = await escapesToSelect();
    check(n > 0, `from ${k.toUpperCase()} with a shape half drawn`, `${n} press(es)`);
  }
  // a selection held: select the rectangle's edge, then arm a tool
  await clickAt(await sketchScreen(0, 8));
  const held = await page.evaluate(() => window.__sindri.sketch.selectedIds?.length ?? window.__sindri.sketch.selected?.size ?? 0);
  await page.keyboard.press("l");
  await page.waitForTimeout(120);
  const n = await escapesToSelect();
  check(n > 0, `from Line with ${held} entit${held === 1 ? "y" : "ies"} selected`, `${n} press(es)`);
  await settle(() => page.evaluate(() => window.__sindri.handleAction("finish")));

  // ===== (5) Ctrl+K =======================================================
  console.log("\n=== Ctrl+K still opens the centred palette ===");
  await page.mouse.move(ptr.x, ptr.y);
  await page.keyboard.press("Control+k");
  await page.waitForTimeout(200);
  st = await paletteState();
  check(st.open === true && st.atPointer === false, "Ctrl+K opened the palette, centred rather than at the pointer");
  await page.keyboard.press("Escape");

  await browser.close();
  console.log(fails ? `\n${fails} FAILED` : "\nall passed");
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
