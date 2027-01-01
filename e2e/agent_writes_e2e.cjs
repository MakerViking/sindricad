// AI-control W1 regression suite: scripted agent tool calls, NO model in the
// loop, replayed through the real app (vite) and the real sidecar, entered
// exactly where the Tauri broker's event enters the bridge
// (window.__sindri.agent.call runs bridge.answer, the function the broker's
// listener calls). Approvals are answered by clicking the REAL approval chip.
//
// The calls live in e2e/agent_calls/*.jsonl, one step per line:
//   {"step": name, "call": tool, "params": {...}, "writes"?: bool (default true),
//    "client"?: str, "capture"?: {var: "path.in.result"},
//    "expect": {"code": "ok" | refusal, "effect"?: {...}, "result"?: {path: value}}}
//   {"step": name, "ui": "allow" | "allowSession" | "deny" | "stop", "approval"?: "$var"}
//   {"step": name, "load": "fixture.json"}            (a human-built document)
//   {"step": name, "busy": "sketch" | "none"}          (the user opens / leaves a tool)
//   {"step": name, "user": "<js>"}                     (the user's own edit, through the store)
// Any call step may carry "snapshot": name, which keeps the document as it was
// BEFORE the step, for a later effect "sameDocAs": name.
// A string "$var" or "$var.path" anywhere in params (a value or an object key)
// is replaced by a capture.
// Effects (all measured, none trusted from the answer):
//   unchanged: document bytes, undo depth and generation all as before the step
//   undoDelta: n                       undo depth moved by n
//   volume: {near, tol}                total volume by geom_measure (exact kernel)
//   volumeDelta: {near, tol}           change of total volume across the step
//   file: {path, minBytes}             that file exists, at least that big
//   restored: true                     document bytes, undo AND redo depth as before
//                                      (the generation moves: it was changed and taken back)
//   selectedFaces: {min}               the viewport selection after view_show
//   sameDocAs: name                    the document's bytes equal a snapshot
//
// THE RULE (the August acceptance run): no step may answer ok:true with nothing
// done. Every expected refusal is checked with `unchanged`, and every ok write
// with a measured effect.
//
// Usage (repo root), vite + sidecar running:
//   SC_TOKEN=<sidecar token> SC_URL=http://localhost:5173 node e2e/agent_writes_e2e.cjs
const fs = require("fs");
const os = require("os");
const path = require("path");
const { chromium } = require("playwright-core");
const { guardPage } = require("./lib/page_guard.cjs");

const TOKEN = process.env.SC_TOKEN;
if (!TOKEN) { console.error("set SC_TOKEN"); process.exit(1); }
const URL = process.env.SC_URL || "http://localhost:5173";
const CHROME = process.env.SC_CHROME
  || ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome-stable",
      "/opt/google/chrome/chrome"].find((p) => fs.existsSync(p));
const ROOT = path.join(__dirname, "agent_calls");
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), "sindri-agent-e2e-"));

let fails = 0;
const check = (label, ok, extra) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

/** obj at path `p` ("a.0.b"). A key that itself contains a dot (a sketch's
 *  dimension name, "pocket.width") is found whole before the path is split. */
const get = (obj, p) => {
  if (obj == null) return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, p)) return obj[p];
  const i = p.indexOf(".");
  const key = (k) => (/^\d+$/.test(k) ? Number(k) : k);
  return i < 0 ? obj[key(p)] : get(obj[key(p.slice(0, i))], p.slice(i + 1));
};

/** Replace "$var" / "$var.path" strings with captured values; {{tmp}} with the scratch dir. */
function fill(v, vars) {
  if (typeof v === "string") {
    if (v.startsWith("$")) {
      const [name, ...rest] = v.slice(1).split(".");
      if (!(name in vars)) throw new Error(`no capture named ${name}`);
      return rest.length ? get(vars[name], rest.join(".")) : vars[name];
    }
    return v.replace("{{tmp}}", SCRATCH);
  }
  if (Array.isArray(v)) return v.map((x) => fill(x, vars));
  // a "$var" KEY is filled too: sketch.edit's values are keyed by dimension id
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k.startsWith("$") ? fill(k, vars) : k, fill(x, vars)]));
  return v;
}

const snapshot = (page) => page.evaluate(() => {
  const s = window.__sindri.store;
  return { doc: s.toJSON(), undo: s.undoHistory(50).length, redo: s.redoHistory(50).length, gen: s.generation };
});

async function volume(page) {
  const r = await page.evaluate(() => window.__sindri.agent.call("geom.measure", {}));
  if (!r.ok) throw new Error(`measure failed: ${JSON.stringify(r)}`);
  return r.result.total?.volume ?? r.result.bodies.reduce((a, b) => a + (b.volume ?? 0), 0);
}

async function settled(page) {
  await page.waitForFunction(() => {
    const s = window.__sindri.store;
    return !s.buildState.building && !!s.buildState.result;
  }, null, { timeout: 60000 });
}

async function runFile(browser, file) {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  guardPage(page);
  await page.goto(`${URL}/?token=${TOKEN}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!window.__sindri?.agent, null, { timeout: 30000 });
  await page.keyboard.press("Escape"); // the startup welcome
  await page.waitForTimeout(300);
  const vars = {};
  const lines = fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim());
  for (const line of lines) {
    const st = JSON.parse(line);
    const label = `${path.basename(file)} :: ${st.step}`;
    if (st.load) {
      const json = fs.readFileSync(path.join(ROOT, st.load), "utf8");
      await page.evaluate((j) => window.__sindri.store.load(j), json);
      await page.waitForTimeout(300);
      await settled(page);
      const bodies = await page.evaluate(() => window.__sindri.store.buildState.result?.bodies?.length ?? 0);
      const errs = await page.evaluate(() => window.__sindri.store.buildState.result?.featureErrors ?? []);
      check(`${label} (built, no errors)`, bodies > 0 && errs.length === 0, `bodies=${bodies} errors=${JSON.stringify(errs)}`);
      continue;
    }
    if (st.user) {
      await page.evaluate((js) => (0, eval)(js), st.user);
      await page.waitForTimeout(300);
      await settled(page);
      check(`${label} (the user edited)`, true);
      continue;
    }
    if (st.busy) {
      if (st.busy === "none") {
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
      } else {
        await page.evaluate((b) => window.__sindri.handleAction(b), st.busy);
      }
      await page.waitForTimeout(400);
      const busy = await page.evaluate(() => window.__sindri.toolBusy());
      check(`${label} (toolBusy ${st.busy !== "none"})`, busy === (st.busy !== "none"));
      continue;
    }
    if (st.ui) {
      const id = st.approval ? fill(st.approval, vars) : null;
      const sel = st.ui === "stop" ? ".agent-stop"
        : `[data-approval="${id}"] .${{ allow: "agent-allow", allowSession: "agent-allow-session", deny: "agent-deny" }[st.ui]}`;
      const el = await page.waitForSelector(sel, { timeout: 5000 }).catch(() => null);
      check(`${label} (the chip is on screen)`, !!el, sel);
      if (el) await el.click();
      await page.waitForTimeout(300);
      continue;
    }
    const params = fill(st.params ?? {}, vars);
    const before = await snapshot(page);
    if (st.snapshot) vars[`@${st.snapshot}`] = before.doc;
    const eff = st.expect?.effect ?? {};
    const vol0 = eff.volumeDelta ? await volume(page) : null;
    const res = await page.evaluate(([tool, p, writes, client]) => window.__sindri.agent.call(tool, p, { writes, client }),
      [st.call, params, st.writes ?? true, st.client ?? "regression"]);
    await page.waitForTimeout(150);
    await settled(page).catch(() => {});
    const code = res.ok ? "ok" : res.error.code;
    const want = st.expect?.code ?? "ok";
    check(`${label}: ${want}`, code === want, code === want ? "" : JSON.stringify(res).slice(0, 600));
    for (const [k, p] of Object.entries(st.capture ?? {})) vars[k] = get(res.ok ? res.result : res.error, p);
    for (const [p, v] of Object.entries(st.expect?.result ?? {})) {
      const got = get(res.ok ? res.result : res.error, p);
      check(`${label}: ${p} = ${JSON.stringify(v)}`, JSON.stringify(got) === JSON.stringify(v), JSON.stringify(got));
    }
    const after = await snapshot(page);
    if (eff.unchanged) {
      check(`${label}: document unchanged`, after.doc === before.doc && after.undo === before.undo && after.gen === before.gen,
        `undo ${before.undo}->${after.undo} gen ${before.gen}->${after.gen} docSame=${after.doc === before.doc}`);
    }
    if (eff.restored) {
      check(`${label}: document restored, no redo left behind`, after.doc === before.doc && after.undo === before.undo && after.redo === before.redo,
        `undo ${before.undo}->${after.undo} redo ${before.redo}->${after.redo} docSame=${after.doc === before.doc}`);
    }
    if (eff.undoDelta !== undefined) {
      check(`${label}: undo depth ${eff.undoDelta >= 0 ? "+" : ""}${eff.undoDelta}`, after.undo - before.undo === eff.undoDelta, `${before.undo}->${after.undo}`);
    }
    if (eff.volume) {
      const v = await volume(page);
      check(`${label}: volume ${eff.volume.near} +/- ${eff.volume.tol}`, Math.abs(v - eff.volume.near) <= eff.volume.tol, `measured ${v}`);
      if (eff.volume.capture) vars[eff.volume.capture] = v;
    }
    if (eff.volumeDelta) {
      const v = await volume(page);
      const d = v - vol0;
      check(`${label}: volume moved ${eff.volumeDelta.near} +/- ${eff.volumeDelta.tol}`, Math.abs(d - eff.volumeDelta.near) <= eff.volumeDelta.tol, `measured ${vol0} -> ${v} (${d})`);
    }
    if (eff.file) {
      const p = fill(eff.file.path, vars);
      const ok = fs.existsSync(p) && fs.statSync(p).size >= eff.file.minBytes;
      check(`${label}: wrote ${path.basename(p)}`, ok, ok ? `${fs.statSync(p).size} bytes` : "missing");
    }
    if (eff.sameDocAs) {
      check(`${label}: the document is exactly as at ${eff.sameDocAs}`, after.doc === vars[`@${eff.sameDocAs}`]);
    }
    if (eff.selectedFaces) {
      const n = await page.evaluate(() => window.__sindri.viewport.getSelectedFaceIds().length);
      check(`${label}: ${n} faces selected on screen`, n >= eff.selectedFaces.min);
    }
  }
  await page.close();
}

(async () => {
  const browser = await chromium.launch({
    ...(CHROME ? { executablePath: CHROME } : {}),
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"],
  });
  const dir = ROOT;
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".jsonl")).sort()) await runFile(browser, path.join(dir, f));
  await browser.close();
  fs.rmSync(SCRATCH, { recursive: true, force: true });
  console.log(fails ? `${fails} FAILED` : "ALL PASS");
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
