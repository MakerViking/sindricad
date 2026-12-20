// Body appearance (2026-12-19, "set custom colors and materials like glass,
// plexi, wood, metals"), checked in a real browser:
//   - right-click a body in the Browser > Appearance... opens the panel, and the
//     body is deselected so the look is not hidden under the selection paint
//   - a preset reaches the body's material (metal reflects, glass is
//     see-through, wood has grain) while a body with only a print colour keeps
//     the default look
//   - Ctrl+Z takes an appearance back with no rebuild
//   - a sketch's fade leaves glass see-through afterwards
//   - View > Print colors shows every body on the default plastic
//
// Usage: SC_TOKEN=<token> [SC_URL=...] [SC_CHROME=...] node e2e/body_appearance_e2e.cjs
const { chromium } = require("playwright-core");

const TOKEN = process.env.SC_TOKEN;
const URL = process.env.SC_URL || "http://localhost:5173";
if (!TOKEN) { console.error("set SC_TOKEN"); process.exit(1); }

let fails = 0;
const check = (ok, label, extra) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

// five separate boxes in a row
const DOC = {
  version: 5, units: "mm", parameters: {},
  features: [0, 50, 100, 165, 240].map((x, i) => ({
    id: `b${i + 1}`, type: "box", length: i === 3 ? 80 : 40, width: 30, height: i === 3 ? 12 : 25, x,
  })),
};

(async () => {
  const executablePath = process.env.SC_CHROME || "/usr/bin/chromium";
  const browser = await chromium.launch({
    ...(require("fs").existsSync(executablePath) ? { executablePath } : {}),
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"],
  });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on("pageerror", (e) => { console.log("PAGEERROR:", e.message); errors.push(e.message); });
  await page.goto(`${URL}/?token=${TOKEN}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!window.__sindri, null, { timeout: 30000 });
  await page.keyboard.press("Escape"); // the welcome screen
  await page.waitForTimeout(300);
  await page.evaluate(() => localStorage.removeItem("sindri.printColorsView"));
  await page.evaluate((d) => window.__sindri.store.loadDocument(d), DOC);
  await page.waitForFunction(
    () => (window.__sindri.store.buildState.result?.bodies?.length ?? 0) >= 5
      && !window.__sindri.store.buildState.building
      && (window.__sindri.viewport.model?.bodies?.length ?? 0) >= 5,
    null, { timeout: 90000 },
  );
  const ids = await page.evaluate(() => window.__sindri.store.buildState.result.bodies.map((b) => b.id));
  check(ids.length === 5, "five bodies built", ids.join(","));
  const mat = (id) => page.evaluate((id) => {
    const m = window.__sindri.viewport.model.bodies.find((b) => b.id === id).mesh.material;
    return { metal: m.metalness, rough: m.roughness, opacity: m.opacity, env: !!m.envMap, wood: !!m.userData.wood, white: m.color.getHex() === 0xffffff };
  }, id);
  let rebuilds = 0;
  await page.evaluate(() => { window.__rebuilds = 0; window.__sindri.store.onBuild((s) => { if (s.building) window.__rebuilds++; }); });

  // the real entry point: the Browser row's right-click menu
  const row = page.locator(".tree-label", { hasText: /^Box$/ }).nth(2);
  await row.click(); // selected, as a user would have it
  await page.waitForTimeout(200);
  await row.click({ button: "right" });
  await page.waitForTimeout(300);
  const item = page.locator(".context-menu .ctx-item").filter({ hasText: /^Appearance/ }).first();
  check((await item.count()) > 0, "the body menu has Appearance...");
  await item.click();
  await page.waitForSelector(".appearance-panel", { timeout: 5000 });
  const sel = await page.evaluate(() => window.__sindri.viewport.getSelectedBodies());
  check(!sel.includes(ids[2]), "opening Appearance deselects the body", JSON.stringify(sel));
  await page.click('.appearance-preset[data-id="glass"]');
  await page.waitForTimeout(300);
  const glass = await mat(ids[2]);
  check(glass.opacity < 0.5 && glass.env, "Glass makes the body see-through and reflective", JSON.stringify(glass));
  check(glass.white, "the material colour stays white (the highlight lives in vertex colours)");
  await page.keyboard.press("Escape"); // close the panel
  await page.waitForTimeout(200);

  await page.evaluate((ids) => {
    const s = window.__sindri.store;
    s.setBodyColorSlot(ids[0], 1);
    s.setBodyAppearance([ids[1]], { preset: "aluminium-polished" });
    s.setBodyAppearance([ids[3]], { preset: "wood-light" });
    s.setBodyAppearance([ids[4]], { preset: "brass" });
  }, ids);
  await page.waitForTimeout(300);
  const [plain, alu, wood, brass] = await Promise.all([mat(ids[0]), mat(ids[1]), mat(ids[3]), mat(ids[4])]);
  check(plain.metal === 0.1 && plain.rough === 0.55 && !plain.env, "a body with only a print colour keeps the default look", JSON.stringify(plain));
  check(alu.metal === 1 && alu.env && alu.rough < 0.2, "polished aluminium is a shiny metal", JSON.stringify(alu));
  check(wood.wood, "wood has grain", JSON.stringify(wood));
  check(brass.metal === 1, "brass is a metal", JSON.stringify(brass));

  // Ctrl+Z on the canvas: brass goes, with no rebuild
  rebuilds = await page.evaluate(() => window.__rebuilds);
  await page.mouse.click(700, 700);
  await page.keyboard.press("Control+z");
  await page.waitForTimeout(400);
  const undone = await mat(ids[4]);
  check(undone.metal === 0.1, "Ctrl+Z takes the brass back", JSON.stringify(undone));
  check((await page.evaluate(() => window.__rebuilds)) === rebuilds, "undoing an appearance does not rebuild");

  // a sketch fades every body; glass must stay glass afterwards
  await page.evaluate(() => { window.__sindri.viewport.setModelDimmed(true); window.__sindri.viewport.setModelDimmed(false); });
  const glassAfter = await mat(ids[2]);
  check(glassAfter.opacity < 0.5, "glass stays see-through after a sketch's fade", JSON.stringify(glassAfter));

  // View > Print colors
  await page.evaluate(() => window.__sindri.handleAction("toggle-print-colors"));
  await page.waitForTimeout(300);
  const pc = await Promise.all(ids.map(mat));
  check(pc.every((m) => m.metal === 0.1 && m.opacity === 1 && !m.wood), "Print colors shows every body on the default plastic", JSON.stringify(pc.map((m) => m.metal)));
  await page.evaluate(() => window.__sindri.handleAction("toggle-print-colors"));
  await page.waitForTimeout(300);
  check((await mat(ids[1])).metal === 1, "turning Print colors off brings the looks back");

  check(errors.length === 0, "no uncaught error over the whole run", errors.slice(0, 2).join(" | "));
  await browser.close();
  console.log(fails ? `\n${fails} check(s) FAILED` : "\nall checks passed");
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
