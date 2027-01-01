// Pattern on Path, in a real browser and against the real sidecar.
//
// The unit tests hold the preview and the build to the same numbers. This is
// the only place the whole chain runs: the ribbon button, clicks that land on
// the curves, the docked panel's own fields and keys, the sketch undo, and the
// solids the sidecar builds from the saved pattern. Each run reads the copies
// back from the MODEL's edges, and where they should be from an oracle written
// here, apart from the app's pathPattern.ts and the sidecar's builder.py.
//
// Usage (from the repo root), with vite on 5173 and the sidecar on 8765:
//   SC_TOKEN=<the sidecar token> node e2e/sketch_path_pattern_e2e.cjs
// SC_CHROME overrides the browser binary (CI uses /usr/bin/google-chrome);
// SC_URL overrides the app origin; SC_SHOT=<dir> saves screenshots there.
const { chromium } = require("playwright-core");

const TOKEN = process.env.SC_TOKEN;
if (!TOKEN) { console.error("set SC_TOKEN"); process.exit(1); }
const APP = process.env.SC_URL || "http://localhost:5173";
const SHOT = process.env.SC_SHOT;

let fails = 0;
const check = (ok, label, extra) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

const DEPTH = 4;
// The app measures a spline by 64 chords a span, which runs about 0.02 mm short
// over these 190 mm curves; the oracle here samples 3000.
const TOL = 0.05;
const P = (pts) => pts.map(([x, y]) => ({ x, y }));
const SPL = [[-60, 0], [-30, 20], [0, -10], [40, 15], [70, 0]];
const TANS = [{ x: 10, y: 90 }, null, { x: -20, y: -80 }, null, null];
const LOOP = [[-40, -20], [0, -32], [35, 0], [5, 30], [-45, 15]];
const LOOP_TANS = [{ x: 70, y: -60 }, null, null, { x: -60, y: 10 }, null];

/** The drawn curve, each span the cubic Bezier P1, P1 + T1/3, P2 - T2/3, P2,
 *  as [x, y, arc length, direction], sampled far finer than either side does. */
function curve(pts, tans, closed) {
  const n = pts.length, N = 3000;
  const at = (k) => (closed ? pts[((k % n) + n) % n] : pts[Math.min(n - 1, Math.max(0, k))]);
  const T = (k) => {
    const q = tans && tans[closed ? k % n : k];
    return q ? [q.x, q.y] : [(at(k + 1)[0] - at(k - 1)[0]) / 2, (at(k + 1)[1] - at(k - 1)[1]) / 2];
  };
  const out = [];
  let s = 0;
  for (let i = 0; i < (closed ? n : n - 1); i++) {
    const a = at(i), b = at(i + 1), m = T(i), q = T(i + 1);
    const B = [a, [a[0] + m[0] / 3, a[1] + m[1] / 3], [b[0] - q[0] / 3, b[1] - q[1] / 3], b];
    for (let j = i ? 1 : 0; j <= N; j++) {
      const t = j / N, u = 1 - t;
      const w = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
      const d = [-3 * u * u, 3 * u * u - 6 * u * t, 6 * u * t - 3 * t * t, 3 * t * t];
      const xy = [0, 1].map((c) => w.reduce((acc, wj, l) => acc + wj * B[l][c], 0));
      const dir = [0, 1].map((c) => d.reduce((acc, dj, l) => acc + dj * B[l][c], 0));
      const last = out[out.length - 1];
      if (last) s += Math.hypot(xy[0] - last[0], xy[1] - last[1]);
      out.push([...xy, s, Math.atan2(dir[1], dir[0])]);
    }
  }
  return {
    len: s,
    at: (d) => {
      const j = out.findIndex((p) => p[2] >= d);
      if (j <= 0) return out[j ? out.length - 1 : 0];
      const a = out[j - 1], b = out[j], f = (d - a[2]) / (b[2] - a[2]);
      return [a[0] + f * (b[0] - a[0]), a[1] + f * (b[1] - a[1]), d, b[3]];
    },
  };
}

const doc = (entities) => ({
  version: 11, units: "mm", parameters: {},
  features: [
    { id: "f1", type: "sketch", plane: "XY", entities, constraints: [] },
    { id: "f2", type: "extrude", sketch: "f1", distance: DEPTH, operation: "new" },
  ],
});

(async () => {
  const executablePath = process.env.SC_CHROME || "/usr/bin/chromium";
  const browser = await chromium.launch({
    ...(require("fs").existsSync(executablePath) ? { executablePath } : {}),
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox",
      ...(process.env.SC_CDP ? [`--remote-debugging-port=${process.env.SC_CDP}`] : [])],
  });
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  const pageErrors = [];
  page.on("crash", () => console.log("PAGE CRASHED"));
  page.on("pageerror", (e) => { pageErrors.push(e.message); console.log("PAGEERROR:", e.message); });

  // Reload on a miss: a dev server sharing its dependency cache with another
  // checkout answers the first load with a 504 while it re-optimises.
  let live = false;
  const query = new URLSearchParams({ token: TOKEN });
  for (let i = 0; i < 4 && !live; i++) {
    await page.goto(`${APP}/?${query}`, { waitUntil: "domcontentloaded" });
    live = await page.waitForFunction(() => !!window.__sindri, null, { timeout: 20000 }).then(() => true, () => false);
  }
  if (!live) { console.error("the app never came up"); process.exit(1); }
  await page.keyboard.press("Escape"); // the welcome modal
  await page.waitForTimeout(400);

  const settled = async () => {
    await page.waitForTimeout(500);
    await page.waitForFunction(() => {
      const s = window.__sindri.store;
      return !s.buildState.building && !!s.buildState.result;
    }, null, { timeout: 60000 });
  };
  const open = async (d) => {
    await page.evaluate((x) => window.__sindri.store.loadDocument(x), d);
    await settled();
  };
  const enter = async () => {
    await page.evaluate(() => {
      const s = window.__sindri;
      s.sketch.enter("XY", s.store, "f1");
    });
    await page.waitForTimeout(1000);
    // the palette floats over the right of the canvas: fold it to its title bar
    const title = page.locator(".palette-title:visible");
    if (await title.getAttribute("aria-expanded") === "true") await title.click();
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      const s = window.__sindri;
      // frame the whole sketch: Fit frames the bodies, which are only the copies
      // built so far, so give it the rest as it is given a canvas to frame
      const box = s.viewport.model.box.clone();
      box.min.set(-70, -50, 0); box.max.set(90, 50, 0);
      s.viewport.fitExtra = () => box;
      s.viewport.fitView();
    });
    // the fit eases, for as long as a slow machine takes: wait until it stops
    const where = () => page.evaluate(() => {
      const s = window.__sindri, q = s.viewport.projectToScreen(s.sketch.plane.to3D(50, 50));
      return `${q.x.toFixed(1)},${q.y.toFixed(1)}`;
    });
    for (let i = 0, same = 0, last = ""; i < 60 && same < 3; i++) {
      await page.waitForTimeout(250);
      const now = await where();
      same = now === last ? same + 1 : 0;
      last = now;
    }
  };
  const finish = async () => {
    await page.evaluate(() => window.__sindri.sketch.finish());
    await settled();
    const err = await page.evaluate(() => window.__sindri.store.buildState.errorMessage);
    check(!err, "the build reports no error", err || "");
  };
  const clickAt = async (x, y, how = {}) => {
    const p = await page.evaluate(([px, py]) => {
      const s = window.__sindri;
      const q = s.viewport.projectToScreen(s.sketch.plane.to3D(px, py));
      return { x: q.x, y: q.y, tag: (document.elementFromPoint(q.x, q.y) || {}).tagName };
    }, [x, y]);
    if (p.tag !== "CANVAS") check(false, `(${x}, ${y}) is on the canvas`, p.tag);
    await page.mouse.move(p.x, p.y);
    if (how.double) await page.mouse.dblclick(p.x, p.y);
    else await page.mouse.click(p.x, p.y);
    await page.waitForTimeout(250);
  };
  const ROW = (id) => `[data-row="${id}"]`;
  const type = async (id, text) => {
    await page.locator(ROW(id)).first().locator("input").fill(text);
    await page.waitForTimeout(150);
  };
  const chip = async (id, v) => {
    await page.locator(ROW(id)).first().locator(`[data-value="${v}"]`).click();
    await page.waitForTimeout(150);
  };
  const panelText = () => page.evaluate(() => document.querySelector('[data-row="path"]')?.parentElement?.innerText ?? "");
  const panelOpen = () => page.evaluate(() => {
    const r = document.querySelector('[data-row="path"]');
    return !!r && r.getClientRects().length > 0;
  });
  const tool = async () => {
    // on the ribbon, or in its "More" list when the ribbon is too narrow for it
    if (!(await page.locator('button[data-action="patternPath"]:visible').count())) {
      await page.locator(".ribbon-overflow:visible").click();
      await page.waitForTimeout(200);
    }
    await page.locator('button[data-action="patternPath"]:visible').first().click();
    await page.waitForTimeout(250);
    check(await panelOpen(), "the panel is open");
  };
  const shot = async (name) => { if (SHOT) await page.screenshot({ path: `${SHOT}/${name}.png` }); };
  const pattern = () => page.evaluate(() => JSON.parse(JSON.stringify(window.__sindri.sketch.patterns)));
  /** the centre of each copy the sketch draws */
  const preview = () => page.evaluate(() => window.__sindri.sketch.derivedEntities().map((e) =>
    "x" in e ? [e.x, e.y] : [(e.x1 + e.x2) / 2, (e.y1 + e.y2) / 2]));
  /** every solid's centre, and its first long side's direction, off the model's bottom edges */
  const model = () => page.evaluate(() => {
    const es = window.__sindri.viewport.visibleEdgeLines()
      .map((e) => e.points).filter((p) => p.every((q) => Math.abs(q[2]) < 1e-6));
    return es.map((p) => {
      const xs = p.map((q) => q[0]), ys = p.map((q) => q[1]);
      const a = p[0], b = p[p.length - 1];
      return {
        c: [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2],
        len: Math.hypot(b[0] - a[0], b[1] - a[1]), dir: Math.atan2(b[1] - a[1], b[0] - a[0]),
      };
    });
  });
  const worst = (got, want) => Math.max(...want.map((w) => Math.min(...got.map((g) => Math.hypot(g[0] - w[0], g[1] - w[1])))));
  const expectAt = (got, want, label) => {
    const w = got.length ? worst(got, want) : Infinity;
    check(got.length === want.length && w < TOL, label, `${got.length} of ${want.length}, worst ${w.toExponential(1)} mm`);
  };
  const even = (c, n, closed) => Array.from({ length: n }, (_, k) => c.at((k * c.len) / (closed ? n : n - 1)));

  /** a place on a 2 mm circle's rim square to the path, so no click lands on the path itself */
  const rim = ([x, y, , a]) => [x - 2 * Math.sin(a), y + 2 * Math.cos(a)];

  // ===== open, on a spline bent by handles: fit, edit, undo, spacing =========
  console.log("\n=== an open spline with tangent handles: fit ===");
  const open1 = curve(SPL, TANS, false);
  const plain = curve(SPL, null, false);
  await open(doc([
    { type: "spline", id: "sp", points: P(SPL), asDrawn: true, tangents: TANS, construction: true },
    { type: "circle", id: "c", x: SPL[0][0], y: SPL[0][1], radius: 2 },
  ]));
  expectAt((await model()).map((e) => e.c), [SPL[0]], "before: the one circle is in the model");
  await enter();
  await clickAt(SPL[0][0] - 2, SPL[0][1]); // the circle's rim, off the spline
  check((await page.evaluate(() => [...window.__sindri.sketch.selected].join())) === "c", "a click selects the circle");
  await tool();
  const mid = open1.at(open1.len * 0.3);
  await clickAt(mid[0], mid[1]); // a place only the HANDLED curve runs through
  check(/mm/.test(await panelText()), "the panel says how long the path is", (await panelText()).replace(/\n+/g, " | "));
  await type("count", "8");
  const want8 = even(open1, 8, false);
  check(worst(even(plain, 8, false), want8) > 2, "the automatic curve would put them elsewhere (else the next checks prove nothing)");
  expectAt(await preview(), want8.slice(1), "live preview: 7 copies, evenly along the handled curve");
  await shot("1-fit-live");
  await page.keyboard.press("Enter"); // focus is in the count field
  await page.waitForTimeout(300);
  check(!(await panelOpen()) && (await pattern()).length === 1, "Enter keeps the pattern and closes the panel");
  await finish();
  expectAt((await model()).map((e) => e.c), want8, "model: 8 solids, on the handled curve");

  console.log("\n=== edit by double-click, undo, redo ===");
  await enter();
  const copy3 = want8[3];
  await clickAt(...rim(copy3), { double: true });
  await page.locator('[data-row="count"]').waitFor({ timeout: 5000 }).catch(() => {});
  check(await panelOpen(), "a double-click on a copy opens its pattern");
  check((await page.locator(ROW("count")).first().locator("input").inputValue()) === "8", "with its count");
  await type("count", "5");
  expectAt(await preview(), even(open1, 5, false).slice(1), "the preview re-spreads to 5, the old copies gone");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(400);
  check((await pattern())[0]?.count === 5, "the edit is kept");
  await page.mouse.move(700, 700);
  await page.keyboard.press("Control+z");
  await page.waitForTimeout(400);
  check((await pattern())[0]?.count === 8 && (await pattern()).length === 1, "Ctrl+Z puts 8 back", JSON.stringify(await pattern()));
  await page.keyboard.press("Control+Shift+z");
  await page.waitForTimeout(400);
  check((await pattern())[0]?.count === 5, "redo brings 5 back", JSON.stringify(await pattern()));

  console.log("\n=== spacing mode ===");
  // the fourth: the second and third lie beside a fit point, which a press takes first
  const five = even(open1, 5, false)[3];
  await clickAt(...rim(five), { double: true });
  await chip("mode", "spacing");
  await type("spacing", "12.5");
  await type("count", "100");
  const fits = Math.floor(open1.len / 12.5) + 1;
  const spaced = Array.from({ length: fits }, (_, k) => open1.at(k * 12.5));
  expectAt(await preview(), spaced.slice(1), `one every 12.5 mm, ${fits} on the path`);
  check((await panelText()).includes(String(fits)), "the panel says how many fit", (await panelText()).replace(/\n+/g, " | "));
  await shot("2-spacing-live");
  await page.locator('[data-panel-action="ok"]:visible').click();
  await page.waitForTimeout(300);
  await finish();
  expectAt((await model()).map((e) => e.c), spaced, "model: the same ones");

  console.log("\n=== the path changes: the copies follow ===");
  const bent = [{ x: 40, y: -90 }, null, { x: -20, y: -80 }, null, null];
  await page.evaluate((t) => {
    const d = JSON.parse(window.__sindri.store.toJSON());
    d.features[0].entities.find((e) => e.id === "sp").tangents = t;
    window.__sindri.store.loadDocument(d);
  }, bent);
  await settled();
  const c2 = curve(SPL, bent, false);
  expectAt((await model()).map((e) => e.c), Array.from({ length: Math.floor(c2.len / 12.5) + 1 }, (_, k) => c2.at(k * 12.5)),
    "another handle, and the model's copies are on the new curve");

  // ===== closed, oriented ====================================================
  console.log("\n=== a closed spline with handles: follow path ===");
  const loop = curve(LOOP, LOOP_TANS, true);
  await open(doc([
    { type: "spline", id: "sp", points: P(LOOP), asDrawn: true, closed: true, tangents: LOOP_TANS, construction: true },
    { type: "rectangle", id: "r", x: LOOP[0][0], y: LOOP[0][1], width: 7, height: 2 },
  ]));
  await enter();
  await clickAt(LOOP[0][0] + 2, LOOP[0][1] - 1);
  check((await page.evaluate(() => [...window.__sindri.sketch.selected].join())).startsWith("r"), "a click selects the rectangle");
  await tool();
  const half = loop.at(loop.len * 0.5);
  await clickAt(half[0], half[1]);
  await type("count", "9");
  await chip("orient", "orient");
  await shot("3-closed-orient-live");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  await finish();
  const want9 = even(loop, 9, true);
  const sides = (await model()).filter((e) => Math.abs(e.len - 7) < 1e-3); // two long sides a rectangle
  check(sides.length === 18, "model: 9 rectangles, none doubled at the seam", `${sides.length} long sides`);
  let off = 0, turn = 0;
  want9.forEach((w) => {
    const near = sides.slice().sort((a, b) => Math.hypot(a.c[0] - w[0], a.c[1] - w[1]) - Math.hypot(b.c[0] - w[0], b.c[1] - w[1])).slice(0, 2);
    off = Math.max(off, Math.hypot((near[0].c[0] + near[1].c[0]) / 2 - w[0], (near[0].c[1] + near[1].c[1]) / 2 - w[1]));
    turn = Math.max(turn, Math.abs(Math.sin(near[0].dir - (w[3] - want9[0][3]))));
  });
  check(off < TOL, "each centred on the handled loop", `worst ${off.toExponential(1)} mm`);
  check(turn < 2e-3, "each turned with the loop's direction", `worst sine ${turn.toExponential(1)}`);
  await shot("4-closed-model");

  // ===== save and reopen =====================================================
  console.log("\n=== save, reopen, edit again ===");
  const text = await page.evaluate(() => window.__sindri.store.toJSON());
  const saved = JSON.parse(text);
  check(saved.version === 13, "saved as v13, so an older build warns", `version ${saved.version}`);
  const before = (await model()).map((e) => e.c);
  await open(doc([{ type: "circle", id: "x", x: 0, y: 0, radius: 1 }]));
  check((await model()).length === 1, "another document is open");
  await page.evaluate((x) => window.__sindri.store.load(x), text);
  await settled();
  expectAt((await model()).map((e) => e.c), before, "reopened: the model is the same");
  const again = await page.evaluate(() => window.__sindri.store.toJSON());
  const sketchOf = (x) => JSON.stringify(JSON.parse(x).features.find((f) => f.id === "f1"));
  check(sketchOf(again) === sketchOf(text), "and saves the same sketch");
  await enter();
  const pat = (await pattern())[0];
  await page.evaluate((id) => window.__sindri.sketch.editPattern(id), pat.id);
  await page.waitForTimeout(300);
  await type("count", "4");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  check((await pattern())[0]?.count === 9 && !(await panelOpen()), "Esc leaves the reopened pattern as it was");
  check(await page.evaluate(() => window.__sindri.sketch.active), "and the sketch stays open");

  // ===== a plain chain and a circle =========================================
  console.log("\n=== a chain of lines, and round a circle ===");
  await open(doc([
    { type: "line", id: "l1", x1: -50, y1: -20, x2: 30, y2: -20, construction: true },
    { type: "line", id: "l2", x1: 30, y1: 20, x2: 30, y2: -20, construction: true },
    { type: "circle", id: "p", x: -20, y: 20, radius: 15, construction: true },
    { type: "circle", id: "c", x: -50, y: -20, radius: 2 },
    { type: "circle", id: "d", x: -5, y: 20, radius: 2 },
  ]));
  await enter();
  await clickAt(-52, -20);
  await tool();
  await clickAt(-10, -20); // one click takes both lines
  await type("count", "7");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  await clickAt(-3, 20);
  await tool();
  await clickAt(-20, 35);
  await type("count", "6");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  await finish();
  const L = [[-50, -20], [-30, -20], [-10, -20], [10, -20], [30, -20], [30, 0], [30, 20]];
  const ring = Array.from({ length: 6 }, (_, k) => [-20 + 15 * Math.cos((k * Math.PI) / 3), 20 + 15 * Math.sin((k * Math.PI) / 3)]);
  expectAt((await model()).map((e) => e.c), [...L, ...ring], "7 round the corner of the L, 6 round the circle");
  await shot("5-chain-model");

  // ===== exact ties ==========================================================
  // Every copy at a corner, and a source in the very middle of its path: which
  // way to turn or to run is a tie, and the browser and the sidecar, whose
  // maths differ in the last bit, used to settle it differently.
  console.log("\n=== the sketch and the model agree where a choice is a tie ===");
  const centreOf = (e) => ("x" in e ? [e.x, e.y] : [(e.x1 + e.x2) / 2, (e.y1 + e.y2) / 2]);
  const tie = async (label, entities, pat, source) => {
    const d = doc(entities);
    d.features[0].patterns = [{ id: "pp", type: "patternPath", ...pat }];
    await open(d);
    const built = (await model()).map((e) => e.c);
    await enter();
    const drawn = await page.evaluate(() => JSON.parse(JSON.stringify(window.__sindri.sketch.derivedEntities())));
    expectAt(built, [...source, ...drawn.map(centreOf)], label);
    return drawn;
  };
  const hexDrawn = await tie("a hexagon path, every copy at a corner, turned with it",
    [{ type: "polygon", id: "h", x: 50, y: 50, radius: 30, sides: 6, angle: 90, construction: true },
      { type: "rectangle", id: "r", x: 19.689, y: 67.5, width: 6, height: 2 }],
    { sources: ["r"], path: ["h"], count: 6, orient: true },
    [[19.689, 66.5], [22.689, 67.5], [19.689, 68.5], [16.689, 67.5]]);
  const l0 = hexDrawn[0]; // the first copy's bottom side, one corner on
  const turned = (Math.atan2(l0.y2 - l0.y1, l0.x2 - l0.x1) * 180) / Math.PI;
  check(Math.abs(turned - 60) < 1e-6, "the first copy is turned by one corner", `${turned.toFixed(4)} degrees`);

  // ===== leaving the sketch with the panel open ==============================
  await page.evaluate(() => window.__sindri.sketch.editPattern("pp"));
  await page.waitForTimeout(300);
  check(await panelOpen(), "the panel is open again");
  await page.evaluate(() => window.__sindri.sketch.cancel()); // Cancel Sketch, after its confirm
  await page.waitForTimeout(300);
  check(!(await panelOpen()), "Cancel Sketch takes the panel with it");

  await tie("a source in the middle of a symmetric spline",
    [{ type: "spline", id: "s", asDrawn: true, points: P([[-20, 0], [-10, 10], [0, 12.5], [10, 10], [20, 0]]), construction: true },
      { type: "circle", id: "c", x: 0, y: 12.5, radius: 1.5 }],
    { sources: ["c"], path: ["s"], count: 4, mode: "spacing", spacing: 7.5 }, [[0, 12.5]]);

  check(pageErrors.length === 0, "no page errors", pageErrors.join("; "));
  await browser.close();
  console.log(fails ? `\n${fails} FAILED` : "\nALL PASS");
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
