// A failure of the step the user just made is selected; anyone else's is not.
//
// The rule is unit-tested (src/features/ownCommit.test.ts, featureStarters.test.ts);
// this covers the wiring in main.ts, which a unit test cannot run:
//   1. Delete on a face that will not heal: the failed Delete Face is selected;
//   2. a Shell committed while another build is still running: that build settles
//      first, and the Shell's own failure must still select the Shell;
//   3. a step whose build was stopped, then another document opened whose own
//      feature with the same id is broken: that one is NOT selected.
// The same flag keeps the message up until dismissed, so selection is read here
// instead of waiting out a timeout.
//
// Usage (from the repo root), with vite on 5173 and the sidecar on 8765:
//   SC_TOKEN=<the sidecar token> node e2e/own_commit_e2e.cjs
// SC_CHROME overrides the browser binary, SC_URL the dev server.
const { chromium } = require("playwright-core");

const TOKEN = process.env.SC_TOKEN;
if (!TOKEN) { console.error("set SC_TOKEN"); process.exit(1); }
const ORIGIN = process.env.SC_URL || "http://localhost:5173";

let fails = 0;
const check = (ok, label, extra) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const BOX = { id: "f1", type: "box", length: 20, width: 20, height: 20, x: 0, y: 0, z: 10 };
const TOP = { kind: "face", by: "nearest", point: [0, 0, 20] };

(async () => {
  const executablePath = process.env.SC_CHROME || "/usr/bin/chromium";
  const browser = await chromium.launch({
    ...(require("fs").existsSync(executablePath) ? { executablePath } : {}),
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on("pageerror", (e) => { check(false, "no page error", e.message); });
  const query = new URLSearchParams({ token: TOKEN });
  await page.goto(`${ORIGIN}/?${query}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!window.__sindri, null, { timeout: 30000 });
  await page.keyboard.press("Escape"); // dismiss the welcome modal
  await page.waitForTimeout(400);

  // Builds can be answered as stopped, or held until released.
  await page.evaluate(() => {
    const g = window.__sindri.store.geometry;
    const real = g.rebuild.bind(g);
    window.__stop = false;
    window.__hold = null;
    window.__builds = 0;
    g.rebuild = async (...a) => {
      window.__builds++;
      if (window.__stop) return { ok: false, error: { code: "cancelled", message: "cancelled" } };
      const held = window.__hold;
      const reply = await real(...a);
      await held;
      return reply;
    };
  });
  /** Run `act`, then wait until a build it asked for has settled. */
  const built = async (act, arg) => {
    const before = await page.evaluate(() => window.__builds);
    await act(arg);
    await page.waitForFunction(
      (b) => window.__builds > b && !window.__sindri.store.buildState.building, before, { timeout: 120000 });
    await page.waitForTimeout(400);
  };
  const load = (features) => built(() => page.evaluate(
    (f) => window.__sindri.store.loadDocument({ version: 5, paramDefs: {}, parameters: {}, features: f }), features));
  const state = () => page.evaluate(() => ({
    selected: document.querySelector(".timeline-node.selected")?.dataset.id ?? null,
    failed: [...document.querySelectorAll(".toast-error")].map((e) => e.textContent.slice(0, 60)),
    features: window.__sindri.store.document.features.map((f) => `${f.id}:${f.type}`),
  }));
  const show = (s) => JSON.stringify(s);

  // --- 1. Delete Face ---------------------------------------------------------
  await load([BOX]);
  const at = await page.evaluate(() => {
    const p = window.__sindri.viewport.projectToScreen({ x: 0, y: 0, z: 20 });
    return { x: p.x, y: p.y };
  });
  await page.mouse.click(at.x, at.y);
  await page.waitForTimeout(300);
  await built(() => page.keyboard.press("Delete"));
  let s = await state();
  check(s.features.includes("f2:deleteFace") && s.failed.length === 1, "Delete Face on a box's top fails out loud", show(s));
  check(s.selected === "f2", "and the failed step is selected", show(s));

  // --- 2. a build already running at commit -----------------------------------
  await load([BOX]);
  await page.evaluate(() => {
    window.__hold = new Promise((r) => { window.__release = r; });
    void window.__sindri.store.rebuildNow(); // without the Shell, and held
  });
  await page.mouse.click(at.x, at.y);
  await page.waitForTimeout(300);
  await page.evaluate(() => window.__sindri.handleAction("shell"));
  const box = page.locator(".dim-input input").first();
  await box.waitFor({ state: "visible", timeout: 10000 });
  await box.fill("500");
  await box.press("Enter");
  s = await state();
  const running = await page.evaluate(() => window.__sindri.store.buildState.building);
  check(running && s.features.includes("f2:shell"), "the Shell was committed while a build was running", show(s));
  // Nothing selected, so only the failure itself can select the Shell.
  await page.evaluate(() => document.activeElement?.blur?.());
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
  s = await state();
  check(s.selected === null && s.failed.length === 0, "nothing is selected and nothing has failed yet", show(s));
  await built(() => page.evaluate(() => { window.__hold = null; window.__release(); }));
  s = await state();
  check(s.failed.length === 1 && s.selected === "f2", "its failure selects it although the older build settled first", show(s));

  // --- 3. another document's feature with the same id --------------------------
  await load([BOX]);
  await page.evaluate(() => { window.__stop = true; });
  await built(() => page.evaluate(() => window.__sindri.handleAction("scale")));
  s = await state();
  check(s.features.includes("f2:scale"), "a Scale is committed and its build stopped", show(s));
  await page.evaluate(() => { window.__stop = false; });
  await load([BOX, { id: "f2", type: "shell", thickness: 500, faces: TOP }]);
  s = await state();
  check(s.failed.length === 1, "the opened document's own Shell fails", show(s));
  check(s.selected === null, "and is neither taken for the user's own commit nor left selected by its id", show(s));

  await browser.close();
  console.log(fails ? `\n${fails} check(s) failed` : "\nall checks passed");
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
