// The feature a face click selects goes when the face does.
//
// Clicking a face also selects the feature that made it, and Delete takes "the
// selected feature" when no face is selected. So:
//   1. a face selected, its body hidden with the eye, Delete: the feature was
//      removed on a body nobody could see;
//   2. Delete on a face, Delete again: the whole feature the face had belonged
//      to was removed;
//   3. faces selected on two bodies, Delete, Delete: Delete Face takes one
//      body's faces and says so, and the second Delete removed a feature of
//      the body whose face had just been left out;
//   4. a feature the user selected by its own chip is theirs: hiding its body
//      does not deselect it.
// The rule is unit-tested (src/features/faceOwnerSelection.test.ts); this covers
// the wiring in main.ts, which a unit test cannot run.
//
// Usage (from the repo root), with vite on 5173 and the sidecar on 8765:
//   SC_TOKEN=<the sidecar token> node e2e/face_owner_selection_e2e.cjs
// SC_CHROME overrides the browser binary, SC_URL the dev server.
const { chromium } = require("playwright-core");
const { guardPage } = require("./lib/page_guard.cjs");

const TOKEN = process.env.SC_TOKEN;
if (!TOKEN) { console.error("set SC_TOKEN"); process.exit(1); }
const ORIGIN = process.env.SC_URL || "http://localhost:5173";

let fails = 0;
const check = (ok, label, extra) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

// Two separate boxes, each with one filleted edge, so Delete Face has a face
// it can heal on either body.
const R = 4;
const DOC = [
  { id: "f1", type: "box", length: 20, width: 20, height: 20, x: -20 },
  { id: "f2", type: "box", length: 20, width: 20, height: 20, x: 20 },
  { id: "f3", type: "fillet", radius: R, edges: [{ kind: "edge", by: "nearest", body: "body1", point: [-10, -10, 0] }] },
  { id: "f4", type: "fillet", radius: R, edges: [{ kind: "edge", by: "nearest", body: "body2", point: [30, -10, 0] }] },
];
const MID = R - R / Math.SQRT2; // the middle of a fillet face, in from its corner
const FILLET_1 = [-10 - MID, -10 + MID, 0];
const FILLET_2 = [30 - MID, -10 + MID, 0];

(async () => {
  const executablePath = process.env.SC_CHROME || "/usr/bin/chromium";
  const browser = await chromium.launch({
    ...(require("fs").existsSync(executablePath) ? { executablePath } : {}),
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  guardPage(page);
  const query = new URLSearchParams({ token: TOKEN });
  await page.goto(`${ORIGIN}/?${query}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!window.__sindri, null, { timeout: 30000 });
  await page.keyboard.press("Escape"); // dismiss the welcome modal
  await page.waitForTimeout(400);

  await page.evaluate(() => {
    window.__settles = 0;
    window.__sindri.store.onBuild((s) => { if (!s.building) window.__settles++; });
  });
  /** Run `act`, then wait until the builds it asked for have settled. */
  const built = async (act) => {
    const before = await page.evaluate(() => window.__settles);
    await act();
    await page.waitForFunction(
      (b) => window.__settles > b && !window.__sindri.store.buildState.building, before, { timeout: 120000 });
    // derived commits (selector upgrades) and their builds
    for (let i = 0; i < 40; i++) {
      await page.waitForTimeout(150);
      if (!(await page.evaluate(() => window.__sindri.store.buildState.building || window.__sindri.store.rebuildDue))) break;
    }
    await page.waitForTimeout(300);
  };
  /** Delete, and long enough for a build to start and settle if it asks for
   *  one. Returns the toasts up just after the key (they time out). */
  const deleteKey = async () => {
    await page.keyboard.press("Delete");
    await page.waitForTimeout(500);
    const toasts = await page.evaluate(() => [...document.querySelectorAll(".toast")].map((e) => e.textContent.trim()));
    await page.waitForFunction(() => !window.__sindri.store.buildState.building && !window.__sindri.store.rebuildDue, null, { timeout: 120000 });
    await page.waitForTimeout(500);
    await page.waitForFunction(() => !window.__sindri.store.buildState.building && !window.__sindri.store.rebuildDue, null, { timeout: 120000 });
    await page.waitForTimeout(300);
    return toasts;
  };
  const load = () => built(() => page.evaluate(
    (f) => window.__sindri.store.loadDocument({ version: 5, paramDefs: {}, parameters: {}, features: f }), DOC));
  const state = () => page.evaluate(() => ({
    selected: document.querySelector(".timeline-node.selected")?.dataset.id ?? null,
    faces: window.__sindri.viewport.selectedFacesForPressPull()?.faceIds ?? [],
    features: window.__sindri.store.document.features.map((f) => `${f.id}:${f.type}`),
    bodyFaces: (window.__sindri.store.buildState.result?.bodies ?? []).map((b) => `${b.id}=${b.faceCount}`),
    errors: (window.__sindri.store.buildState.result?.featureErrors ?? []).length,
  }));
  const show = (s) => JSON.stringify(s);
  const clickFace = async (p, ctrl = false) => {
    const at = await page.evaluate(([x, y, z]) => {
      const s = window.__sindri.viewport.projectToScreen({ x, y, z });
      return { x: s.x, y: s.y };
    }, p);
    if (ctrl) await page.keyboard.down("Control");
    await page.mouse.move(at.x, at.y, { steps: 4 });
    await page.mouse.click(at.x, at.y);
    if (ctrl) await page.keyboard.up("Control");
    await page.waitForTimeout(300);
  };
  const setVisible = (id, on) => page.evaluate(([id, on]) => window.__sindri.store.setBodyVisibility(id, on), [id, on]).then(() => page.waitForTimeout(300));
  const ALL = ["f1:box", "f2:box", "f3:fillet", "f4:fillet"];
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  // --- 1. face selected, body hidden, Delete ----------------------------------
  await load();
  await clickFace(FILLET_2);
  let s = await state();
  check(s.faces.length === 1 && s.selected === "f4", "control: clicking the fillet's face selects the face and the Fillet", show(s));
  await setVisible("body2", false);
  s = await state();
  check(s.faces.length === 0, "hiding the body takes its face out of the selection", show(s));
  check(s.selected === null, "and the Fillet that click selected is not left selected", show(s));
  await deleteKey();
  s = await state();
  check(same(s.features, ALL), "Delete then changes nothing on the hidden body", show(s));

  // --- 4. a feature selected by its own chip stays selected -------------------
  await setVisible("body2", true);
  await clickFace(FILLET_2);
  await page.locator('.timeline-node[data-id="f4"]').click();
  await page.waitForTimeout(200);
  s = await state();
  check(s.selected === "f4" && s.faces.length === 1, "control: the Fillet selected by its chip, its face still selected", show(s));
  await setVisible("body2", false);
  s = await state();
  check(s.faces.length === 0 && s.selected === "f4", "hiding the body leaves the user's own selection of the Fillet alone", show(s));
  await setVisible("body2", true);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);

  // --- 2. Delete on a face, Delete again --------------------------------------
  await load();
  await clickFace(FILLET_1);
  s = await state();
  check(s.faces.length === 1 && s.selected === "f3", "control: the first body's fillet face is selected", show(s));
  await deleteKey();
  s = await state();
  check(same(s.features, [...ALL, "f5:deleteFace"]) && s.errors === 0, "Delete removes the face", show(s));
  check(s.selected === null, "and leaves no feature selected", show(s));
  await deleteKey();
  s = await state();
  check(same(s.features, [...ALL, "f5:deleteFace"]), "a second Delete does nothing: the Fillet the face belonged to is still there", show(s));

  // --- 3. faces on two bodies, Delete, Delete ---------------------------------
  await load();
  await clickFace(FILLET_1);
  await clickFace([18, 2, 10], true); // the second box's top face
  s = await state();
  check(s.faces.length === 2, "control: one face selected on each body", show(s));
  const toasts = await deleteKey();
  s = await state();
  check(same(s.features, [...ALL, "f5:deleteFace"]) && s.errors === 0, "Delete removes the first body's face", show(s));
  check(toasts.some((m) => /one body at a time/.test(m)), "and says it left the other body's face out", JSON.stringify(toasts));
  await deleteKey();
  s = await state();
  check(same(s.features, [...ALL, "f5:deleteFace"]), "a second Delete removes nothing on the body that was left out", show(s));

  await browser.close();
  console.log(fails ? `\n${fails} check(s) failed` : "\nall checks passed");
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
