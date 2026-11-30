// The checker's app half: opens a saved SindriCAD document in the real frontend
// (headless chromium) on the checker's OWN sidecar + vite (never the run's), lets
// it build exactly as File > Open would, and writes down what the app and the
// kernel say about it. It trusts nothing the cold model said: its only input is
// the saved file.
//
// Writes <out>/app.json:
//   features [{id,type,suppressed}], rollbackIndex, featureCount, error,
//   featureErrors, diagnostics (raw), chips {warn:[{id,title}], error:[...]}
//   (the timeline's own amber / red classes, read off the DOM), bodies
//   [{id,name,visible}], params [{name,expr,value,unit,target?}],
//   mass (massProperties with checks: validity + watertightness, per body),
//   step {bodyId: path} (each visible body exported as STEP by the sidecar),
//   perturb [{param, from, to, ok, error?, step?}] (each named parameter + delta,
//   rebuilt from the saved file each time, then exported again).
//
// Usage: SC_URL=http://localhost:5471 SC_TOKEN=evaltok node measure_doc.cjs <doc.json> <out dir> [--no-perturb]
const fs = require("fs");
const path = require("path");
const { chromium } = require(path.join(__dirname, "../../../node_modules/playwright-core"));

const [DOC, OUT] = process.argv.slice(2);
const PERTURB = !process.argv.includes("--no-perturb");
const DELTA = 1; // mm (or one count) added to each named parameter
const URL = process.env.SC_URL, TOKEN = process.env.SC_TOKEN || "evaltok";
fs.mkdirSync(OUT, { recursive: true });
const docText = fs.readFileSync(DOC, "utf8");

async function loadAndBuild(page, text) {
  await page.evaluate((j) => window.__sindri.store.load(j), text);
  await settle(page);
}

async function settle(page) {
  // the bridge's own wait: the generation the store is at, built
  const gen = await page.evaluate(() => window.__sindri.store.generation);
  await page.evaluate((g) => window.__sindri.agent.call("build.status", { waitFor: g }), gen);
  await page.waitForFunction(() => !window.__sindri.store.buildState.building && !!window.__sindri.store.buildState.result, null, { timeout: 300000 });
  await page.waitForTimeout(400); // the timeline renders on the build's event
}

async function exportBodies(page, dir) {
  fs.mkdirSync(dir, { recursive: true });
  return page.evaluate(async (d) => {
    const s = window.__sindri.store;
    const doc = s.buildDocument();
    const out = {};
    const vis = (id) => s.bodyVisibilityOverride?.(id) !== false;
    for (const b of s.buildState.result?.bodies ?? []) {
      if (!vis(b.id)) continue;
      const p = `${d}/${b.id}.step`;
      const r = await window.geometry.export(doc, "step", p, { body: b.id });
      out[b.id] = r.ok ? p : { error: r.message ?? "export failed" };
    }
    return out;
  }, dir);
}

(async () => {
  const browser = await chromium.launch({
    executablePath: "/usr/bin/chromium",
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"],
  });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  await page.goto(`${URL}/?token=${TOKEN}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!window.__sindri?.agent, null, { timeout: 60000 });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  await loadAndBuild(page, docText);

  const app = await page.evaluate(() => {
    const s = window.__sindri.store;
    const r = s.buildState.result ?? {};
    const chip = (cls) => [...document.querySelectorAll(`.timeline-node.${cls}`)].map((n) => ({ id: n.dataset.id, title: n.title }));
    const defs = s.document.paramDefs ?? {};
    return {
      features: s.document.features.map((f) => ({ id: f.id, type: f.type, suppressed: s.isSuppressed(f.id) })),
      rollbackIndex: s.rollbackIndex,
      featureCount: s.document.features.length,
      error: s.buildState.error ?? r.error ?? null,
      featureErrors: r.featureErrors ?? [],
      diagnostics: r.diagnostics ?? [],
      chips: { warn: chip("warn"), error: chip("error") },
      bodies: (r.bodies ?? []).map((b) => ({ id: b.id, name: b.name,
        visible: s.bodyVisibilityOverride?.(b.id) !== false })),
      params: Object.entries(defs).map(([name, d]) => ({ name, expr: d.expr, value: d.value, unit: d.unit, ...(d.target ? { target: d.target } : {}) })),
    };
  });
  app.mass = await page.evaluate(async () => {
    const s = window.__sindri.store;
    const r = await window.geometry.massProperties(s.buildDocument(), { checks: true });
    return r.ok ? r.result : { error: r.message };
  });
  app.step = await exportBodies(page, path.join(OUT, "base"));

  app.perturb = [];
  if (PERTURB) {
    // every parameter the model NAMED (an auto-named dN bound to one field is the
    // inspector's binding, not a named parameter)
    const named = app.params.filter((p) => !(/^d\d+$/.test(p.name) && p.target) && typeof p.value === "number" && p.unit !== "deg");
    for (const p of named) {
      const to = Math.round((p.value + DELTA) * 1e6) / 1e6;
      await loadAndBuild(page, docText);
      const err = await page.evaluate(([n, e]) => window.__sindri.store.setParamExpr(n, e), [p.name, String(to)]);
      if (err) { app.perturb.push({ param: p.name, from: p.value, to, ok: false, error: String(err) }); continue; }
      await settle(page);
      const st = await page.evaluate(() => {
        const s = window.__sindri.store;
        const r = s.buildState.result ?? {};
        return { error: s.buildState.error ?? r.error ?? null, featureErrors: (r.featureErrors ?? []).length };
      });
      if (st.error || st.featureErrors) { app.perturb.push({ param: p.name, from: p.value, to, ok: false, error: st.error ?? `${st.featureErrors} feature errors` }); continue; }
      const step = await exportBodies(page, path.join(OUT, `p_${p.name.replace(/[^A-Za-z0-9_]/g, "_")}`));
      app.perturb.push({ param: p.name, from: p.value, to, ok: true, step });
    }
  }
  app.pageErrors = pageErrors;
  fs.writeFileSync(path.join(OUT, "app.json"), JSON.stringify(app, null, 1));
  await browser.close();
  console.log("MEASURED", path.join(OUT, "app.json"));
})().catch((e) => { console.error(e); process.exit(2); });
