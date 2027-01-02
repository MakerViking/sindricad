// Nothing under an open dialog or tool may change by accident, in the running app.
//
//  - Delete or a tool key pressed while About, 3D Mouse Settings or the print
//    mapping dialog is open must not reach the model, or the open sketch,
//    behind it, and Tab must not leave the dialog.
//  - The sketch being edited cannot be deleted from its Timeline chip, its
//    Browser row or the Edit menu: Finish then dropped the whole edit.
//  - An origin row clicked while Move runs must not open a sketch over it.
//  - A second document whose f3 fails must say so, even when the first
//    document's f3 failed too.
//
// src/ui/modalKeys.test.ts and historyLock.test.ts drive the parts; this is the
// oracle for main.ts's wiring of them.
//
// Usage (from the repo root), with vite on 5173 and the sidecar on 8765:
//   SC_TOKEN=<the sidecar token> node e2e/modal_gating_e2e.cjs
// SC_CHROME overrides the browser, SC_URL the dev-server origin (any port but
// 5173 also needs that origin in SINDRI_EXTRA_ORIGINS on the sidecar).
const { chromium } = require("playwright-core");
const { guardPage } = require("./lib/page_guard.cjs");
const fs = require("fs");

const TOKEN = process.env.SC_TOKEN;
if (!TOKEN) { console.error("set SC_TOKEN"); process.exit(1); }

let fails = 0;
const check = (ok, label, extra) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const DOC = {
  version: 5, units: "mm", parameters: {}, paramDefs: {},
  features: [
    { id: "f1", type: "sketch", plane: "XY", entities: [{ id: "e0", type: "circle", x: 0, y: 0, radius: 10 }] },
    { id: "f2", type: "extrude", sketch: "f1", distance: 10, operation: "new" },
  ],
};
const FAILING = { ...DOC, features: [...DOC.features, { id: "f3", type: "extrude", sketch: "gone", distance: 5, operation: "new" }] };

(async () => {
  const executablePath = process.env.SC_CHROME || "/usr/bin/chromium";
  const browser = await chromium.launch({
    ...(fs.existsSync(executablePath) ? { executablePath } : {}),
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"],
  });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  guardPage(page);
  await page.goto(`${process.env.SC_URL || "http://localhost:5173"}/?token=${TOKEN}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!window.__sindri, null, { timeout: 30000 });
  await page.keyboard.press("Escape"); // dismiss the welcome screen
  await page.evaluate(() => {
    window.__settles = 0;
    window.__sindri.store.onBuild((s) => { if (!s.building && s.result) window.__settles++; });
  });

  const load = async (doc) => {
    const before = await page.evaluate(() => window.__settles);
    await page.evaluate((d) => window.__sindri.store.loadDocument(d), doc);
    await page.waitForFunction((b) => window.__settles > b && !window.__sindri.store.buildState.building, before, { timeout: 120000 });
    await page.waitForTimeout(300);
  };
  const ids = () => page.evaluate(() => window.__sindri.store.document.features.map((f) => f.id).join());
  const busy = () => page.evaluate(() => Object.entries(window.__sindri.busyWhy()).filter(([, v]) => v).map(([k]) => k).join());
  const status = () => page.locator(".status").first().textContent();
  const chip = (id) => page.locator(`.timeline-node[data-id="${id}"]`);
  const menu = async (bar, item) => {
    await page.locator("#menubar .menu-btn", { hasText: bar }).first().click();
    await page.locator(".menu-popup:not(.hidden) .menu-item", { hasText: item }).first().click();
  };
  const ctx = (item) => page.locator(".context-menu .ctx-item", { hasText: item }).first().click();

  console.log("\n=== keys under a dialog ===");
  const dialogs = {
    "About": [() => menu("Help", "About"), ".choice-backdrop"],
    "3D Mouse Settings": [() => menu("View", "3D Mouse Settings"), ".modal-overlay"],
    "print mapping": [() => page.evaluate(async () => {
      const m = await import("/src/print/printDialog.ts");
      void m.filamentMappingDialog([{ index: 0, name: "PLA", color: "#ff0000" }], [{ index: 0, present: true, vendor: "", material: "PLA", color: "#ff0000" }]);
    }), ".choice-backdrop"],
  };
  for (const [name, [open, sel]] of Object.entries(dialogs)) {
    await load(DOC);
    await chip("f2").click();
    await open();
    await page.waitForSelector(sel, { timeout: 5000 });
    await page.keyboard.press("Delete");
    check(await ids() === "f1,f2", `${name}: Delete leaves the selected feature`, await ids());
    await page.keyboard.press("m");
    check(await busy() === "choice", `${name}: counts as open, and M starts no tool under it`, await busy());
    await page.keyboard.press("Escape");
    await page.waitForTimeout(100);
    check(await page.locator(sel).count() === 0 && await busy() === "", `${name}: Esc closes it`, await busy());
    // a failure above must not leave the dialog or the tool in the next one's way
    await page.evaluate((q) => document.querySelector(q)?.remove(), sel);
  }
  await chip("f2").click();
  await page.keyboard.press("Delete");
  check(await ids() === "f1", "control: with no dialog, Delete does remove it", await ids());

  await load(DOC);
  await dialogs["print mapping"][0]();
  await page.waitForSelector(".choice-backdrop", { timeout: 5000 });
  let inside = true;
  for (let i = 0; i < 16; i++) {
    await page.keyboard.press(i < 8 ? "Tab" : "Shift+Tab");
    inside &&= await page.evaluate(() => !!document.activeElement?.closest(".choice-backdrop"));
  }
  check(inside, "Tab and Shift+Tab stay inside the dialog");
  await page.keyboard.press("Escape");

  console.log("\n=== keys under a dialog opened over a sketch ===");
  const forms = {
    "Settings": [() => menu("Edit", "Settings"), ".settings-card"],
    "Customize Shortcuts": [() => menu("Help", "Customize"), ".modal-overlay"],
    "the bug report": [() => page.locator(".bug-report-btn").click(), ".bug-report-card"],
  };
  const inModule = (path, call) => page.evaluate(`import(${JSON.stringify(path)}).then((m) => void m.${call})`);
  forms["the TinkerAtlas sign-in"] = [() => inModule("/src/tinkeratlas/account.ts", "openSignInDialog()"), ".ta-signin"];
  forms["the publish form"] = [() => inModule("/src/tinkeratlas/publish.ts", 'publishForm("A model")'), ".ta-publish"];
  const overSketch = { ...dialogs, ...forms };
  for (const [name, [open, sel]] of Object.entries(overSketch)) {
    await load(DOC);
    await chip("f1").dblclick();
    await page.waitForFunction(() => window.__sindri.sketch.active, null, { timeout: 5000 });
    await page.evaluate(() => window.__sindri.sketch.selected.add("e0"));
    await open();
    await page.waitForSelector(sel, { timeout: 5000 });
    const state = () => page.evaluate(() => {
      const s = window.__sindri.sketch;
      return [s.entities.some((e) => e.id === "e0") && "e0", s.tool, [...s.selected].join()].join("/");
    });
    await page.locator(sel).locator("button").last().focus();
    for (const k of ["Delete", "l", "Escape"]) await page.keyboard.press(k);
    await page.waitForTimeout(100);
    check(await state() === "e0/select/e0", `${name}: Delete, L and Esc leave the sketch alone`, await state());
    check(await page.locator(sel).count() === 0, `${name}: and Esc closes it`);
    await page.evaluate((q) => document.querySelector(q)?.remove(), sel);
    await page.keyboard.press("Delete");
    if (name === "About") check(await state() === "false/select/", "control: with no dialog, Delete does remove it", await state());
    await page.evaluate(() => window.__sindri.sketch.cancel());
  }

  console.log("\n=== keys under a dialog opened over a running tool ===");
  // Enter commits a tool and Esc cancels it: the dialog's, not the tool's.
  for (const [name, [open, sel]] of Object.entries(forms)) {
    await load(DOC);
    await page.evaluate(() => window.__sindri.viewport.setSelectedBodies([window.__sindri.store.buildState.result.bodies[0].id]));
    await page.evaluate(() => window.__sindri.handleAction("move"));
    await page.waitForTimeout(150); // the tool focuses its box once more a frame later
    await open();
    await page.waitForSelector(sel, { timeout: 5000 });
    let held = true;
    for (let i = 0; i < 16; i++) {
      await page.keyboard.press(i < 8 ? "Tab" : "Shift+Tab");
      held &&= await page.evaluate((q) => !!document.activeElement?.closest(q), sel);
    }
    check(held, `${name}: Tab stays inside`);
    await page.evaluate(() => document.activeElement?.blur());
    if (name !== "the publish form") await page.keyboard.press("Enter"); // (there it submits)
    await page.keyboard.press("Escape");
    await page.waitForTimeout(100);
    check(await page.locator(sel).count() === 0, `${name}: Esc closes it`);
    check(await busy() === "move" && await ids() === "f1,f2", `${name}: Move is still running`, `${await busy()} ${await ids()}`);
    await page.evaluate((q) => document.querySelector(q)?.remove(), sel);
    await page.keyboard.press("Escape");
  }

  console.log("\n=== the bug report's text can be edited ===");
  await load(DOC);
  await forms["the bug report"][0]();
  await page.waitForSelector(".bug-desc", { timeout: 5000 });
  const text = () => page.locator(".bug-desc").inputValue();
  await page.keyboard.type("hole");
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Control+x");
  check(await text() === "", "Ctrl+X cuts", await text());
  await page.keyboard.press("Control+v");
  await page.keyboard.press("Control+v");
  check(await text() === "holehole", "Ctrl+V pastes", await text());
  await page.keyboard.press("Control+z");
  check(await text() === "hole", "Ctrl+Z undoes the typing, not the model", `${await text()} ${await ids()}`);
  await page.keyboard.press("End");
  await page.keyboard.type("s");
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Control+Insert");
  await page.keyboard.press("Shift+Insert");
  await page.keyboard.press("Shift+Insert");
  check(await text() === "holesholes", "Ctrl+Insert copies and Shift+Insert pastes", await text());
  await page.keyboard.press("Escape");

  console.log("\n=== the sketch being edited cannot be deleted under it ===");
  await load(DOC);
  await chip("f1").dblclick();
  await page.waitForFunction(() => window.__sindri.sketch.active, null, { timeout: 5000 });
  await chip("f1").click({ button: "right" });
  await ctx("Delete");
  check(await ids() === "f1,f2", "Timeline > Delete is refused", await ids());
  check(/Finish or cancel the sketch/.test(await status()), "and says why", await status());
  await page.locator("#browser .feature-row", { hasText: "Sketch" }).last().click({ button: "right" });
  await ctx("Delete");
  check(await ids() === "f1,f2", "Browser > Delete is refused", await ids());
  await menu("Edit", "Delete");
  check(await ids() === "f1,f2", "Edit > Delete is refused", await ids());
  await page.evaluate(() => window.__sindri.sketch.cancel());

  console.log("\n=== an origin row while Move runs ===");
  await load(DOC);
  await page.evaluate(() => window.__sindri.viewport.setSelectedBodies([window.__sindri.store.buildState.result.bodies[0].id]));
  await page.evaluate(() => window.__sindri.handleAction("move"));
  check(await busy() === "move", "Move is running", await busy());
  await page.locator("#browser .feature-row", { hasText: "XY plane" }).first().click();
  check(await busy() === "move", "no sketch opened over it", await busy());
  await page.keyboard.press("Escape");

  console.log("\n=== a failure in the next document is said ===");
  const errors = () => page.locator(".toast-error:not(.toast-out) .toast-msg").allTextContents();
  await load(FAILING);
  check((await errors()).length === 1, "the first document's f3 failed out loud", JSON.stringify(await errors()));
  await load(FAILING);
  check((await errors()).length === 1, "and so did the second document's f3", JSON.stringify(await errors()));

  await browser.close();
  console.log(fails ? `\n${fails} FAILED` : "\nall passed");
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
