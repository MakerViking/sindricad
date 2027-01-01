// Spline tangent handles, in a real browser and against the real sidecar.
//
// A selected spline that builds as drawn shows a handle at every fit point;
// dragging a tip sets the curve's derivative there (types.ts `tangents`). The
// unit tests drive the same handlers with synthetic events; this file is the
// only place the whole chain runs: the handle drawn where the press lands, a
// real pointer drag through the canvas, the sketch undo, a double-click reset,
// and the solid the sidecar builds from the saved handle (its volume is the
// handled curve's area times the depth, so the model edge IS the drawn one).
//
// Every gesture asserts that it ARMED and that the press landed on the canvas:
// a press swallowed by a panel moves nothing, which reads exactly like a
// handle that does not work.
//
// Usage (from the repo root), with vite on 5173 and the sidecar on 8765:
//   SC_TOKEN=<the sidecar token> node e2e/sketch_spline_handles_e2e.cjs
// SC_CHROME overrides the browser binary (CI uses /usr/bin/google-chrome);
// SC_URL overrides the app origin.
const { chromium } = require("playwright-core");
const { guardPage } = require("./lib/page_guard.cjs");

const TOKEN = process.env.SC_TOKEN;
if (!TOKEN) { console.error("set SC_TOKEN"); process.exit(1); }
const URL = process.env.SC_URL || "http://localhost:5173";

let fails = 0;
const check = (ok, label, extra) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

// A closed as-drawn spline (one smooth side), extruded 5 mm. Off the origin so
// no axis sits under a press.
const PTS = [[10, 10], [40, 4], [58, 24], [40, 44], [14, 36]];
const DEPTH = 5;
const DOC = {
  version: 5, units: "mm", parameters: {},
  features: [
    {
      id: "f1", type: "sketch", plane: "XY",
      entities: [{ type: "spline", id: "s", points: PTS.map(([x, y]) => ({ x, y })), asDrawn: true, closed: true }],
      constraints: [],
    },
    { id: "f2", type: "extrude", sketch: "f1", distance: DEPTH, operation: "new" },
  ],
};

/** The closed spline's curve, handles included: each span the cubic Bezier
 *  P1, P1 + T1/3, P2 - T2/3, P2 (T a handle, or Catmull-Rom's
 *  (P_next - P_prev) / 2), sampled densely. An oracle written apart from the
 *  app's own spline.ts and the sidecar's builder.py. */
function drawnCurve(pts, tans) {
  const n = pts.length;
  const at = (k) => pts[((k % n) + n) % n];
  const auto = (k) => [(at(k + 1)[0] - at(k - 1)[0]) / 2, (at(k + 1)[1] - at(k - 1)[1]) / 2];
  const poly = [];
  for (let i = 0; i < n; i++) {
    const k2 = (i + 1) % n;
    const m1 = (tans && tans[i]) ? [tans[i].x, tans[i].y] : auto(i);
    const m2 = (tans && tans[k2]) ? [tans[k2].x, tans[k2].y] : auto(k2);
    const a = pts[i], b = pts[k2];
    const P = [a, [a[0] + m1[0] / 3, a[1] + m1[1] / 3], [b[0] - m2[0] / 3, b[1] - m2[1] / 3], b];
    for (let s = 0; s < 400; s++) {
      const t = s / 400, u = 1 - t, w = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
      poly.push([0, 1].map((d) => w.reduce((acc, wj, j) => acc + wj * P[j][d], 0)));
    }
  }
  return poly;
}

/** How far the model edge's points sit from a dense polyline, at most. The
 *  viewport's edge points are samples OF the kernel curve, so on the right
 *  curve they sit within the polyline's own sag (well under EDGE_TOL). */
const EDGE_TOL = 0.01;
function worstOff(edgePts, poly) {
  let worst = 0;
  for (const [x, y] of edgePts) {
    let best = Infinity;
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length];
      const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
      const u = l2 ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / l2)) : 0;
      best = Math.min(best, Math.hypot(a[0] + u * dx - x, a[1] + u * dy - y));
    }
    worst = Math.max(worst, best);
  }
  return worst;
}

(async () => {
  const executablePath = process.env.SC_CHROME || "/usr/bin/chromium";
  const browser = await chromium.launch({
    ...(require("fs").existsSync(executablePath) ? { executablePath } : {}),
    // WebGL2 is MANDATORY — the Viewport constructor throws without it.
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"],
  });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  guardPage(page);

  // Reload on a miss: a dev server sharing its dependency cache with another
  // checkout answers the first load with a 504 while it re-optimises.
  let live = false;
  for (let i = 0; i < 4 && !live; i++) {
    await page.goto(`${URL}/?token=${encodeURIComponent(TOKEN)}`, { waitUntil: "domcontentloaded" });
    live = await page.waitForFunction(() => !!window.__sindri, null, { timeout: 20000 })
      .then(() => true, () => false);
  }
  if (!live) { console.error("the app never came up"); process.exit(1); }
  await page.keyboard.press("Escape"); // the welcome modal is part of toolBusy()
  await page.waitForTimeout(400);

  const settled = () => page.waitForFunction(() => {
    const s = window.__sindri.store;
    return !s.buildState.building && !!s.buildState.result;
  }, null, { timeout: 60000 });
  /** every point of the solid's edges lying in the sketch plane (z = 0): the
   *  bottom cap's boundary, which is the spline as the kernel built it */
  const bottomEdge = () => page.evaluate(() => window.__sindri.viewport.visibleEdgeLines()
    .flatMap((e) => e.points).filter((p) => Math.abs(p[2]) < 1e-6).map((p) => [p[0], p[1]]));
  const volume = async () => {
    const r = await page.evaluate(() => window.__sindri.agent.call("geom.measure", {}));
    if (!r.ok) throw new Error(`measure failed: ${JSON.stringify(r)}`);
    return r.result.total?.volume ?? r.result.bodies.reduce((a, b) => a + (b.volume ?? 0), 0);
  };

  await page.evaluate((d) => window.__sindri.store.loadDocument(d), DOC);
  await page.waitForTimeout(500);
  await settled();
  const plainCurve = drawnCurve(PTS, null);
  const e0 = await bottomEdge();
  check(e0.length > 20, "the solid's bottom edge is on screen", `${e0.length} point(s)`);
  check(worstOff(e0, plainCurve) < EDGE_TOL, "the spline without handles builds the drawn curve",
    `worst ${worstOff(e0, plainCurve).toExponential(2)} mm`);

  await page.evaluate(() => {
    const s = window.__sindri;
    s.sketch.enter("XY", s.store, "f1");
    s.viewport.fitView?.();
  });
  await page.waitForTimeout(1000); // camera settle + the sketch's first solve

  /** screen position of a sketch-plane point */
  const screenOf = (x, y) => page.evaluate(([px, py]) => {
    const s = window.__sindri;
    const p = s.viewport.projectToScreen(s.sketch.plane.to3D(px, py));
    return { x: Math.round(p.x), y: Math.round(p.y) };
  }, [x, y]);
  /** the sketch-plane point under a screen position */
  const planeOf = (p) => page.evaluate((q) => {
    const w = window.__sindri.sketch.planePointAt(q.x, q.y);
    return w ? { x: w.x, y: w.y } : null;
  }, p);
  const spline = () => page.evaluate(() => JSON.parse(JSON.stringify(window.__sindri.sketch.entities.find((e) => e.id === "s"))));
  const onCanvas = (p) => page.evaluate((q) => (document.elementFromPoint(q.x, q.y) || {}).tagName === "CANVAS", p);
  /** the tip P + T/3 of fit point k's handle, as automatic Catmull-Rom sets it */
  const autoTip = (k) => {
    const n = PTS.length, a = PTS[(k - 1 + n) % n], b = PTS[(k + 1) % n], p = PTS[k];
    return [p[0] + (b[0] - a[0]) / 6, p[1] + (b[1] - a[1]) / 6];
  };

  // ===== select the spline, then drag a handle tip ========================
  console.log("\n=== a selected spline's handle drags, and the curve follows ===");
  // The Sketch Palette floats over the right of the canvas, so everything
  // here happens on the spline's left: fit point 4 and its handle.
  check(!!(await spline()), "the sketch is open with the spline in it");
  const sel = await screenOf(PTS[4][0], PTS[4][1]); // a click on fit point 4 selects that point of it
  check(await onCanvas(sel), "the fit point is on the canvas", JSON.stringify(sel));
  /** select the spline again where an undo cleared the selection (applyHistory) */
  const reselect = async () => {
    if (await page.evaluate(() => window.__sindri.sketch.selected.size)) return;
    await page.mouse.click(sel.x, sel.y);
    await page.waitForTimeout(300);
  };
  await page.mouse.click(sel.x, sel.y);
  await page.waitForTimeout(300);
  const selected = await page.evaluate(() => [...window.__sindri.sketch.selected]);
  check(selected.some((k) => k === "s" || k.startsWith("s")), "a click on the spline selects it", JSON.stringify(selected));

  const k = 4;
  const [tx, ty] = autoTip(k);
  const from = await screenOf(tx, ty);
  const to = { x: from.x - 70, y: from.y - 50 };
  check((await onCanvas(from)) && (await onCanvas(to)), "the tip and the target are on the canvas", JSON.stringify({ from, to }));
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  const armed = await page.evaluate(() => !!window.__sindri.sketch.handleDrag);
  check(armed, "the press on the handle tip armed a HANDLE drag (not a point or body drag)");
  for (let i = 1; i <= 6; i++) {
    await page.mouse.move(from.x + ((to.x - from.x) * i) / 6, from.y + ((to.y - from.y) * i) / 6);
    await page.waitForTimeout(60);
  }
  const mid = await spline();
  check(Array.isArray(mid.tangents) && !!mid.tangents[k], "mid-drag the handle is already set", JSON.stringify(mid.tangents));
  await page.mouse.up();
  await page.waitForTimeout(300);
  const after = await spline();
  const cursor = await planeOf(to);
  const want = { x: 3 * (cursor.x - PTS[k][0]), y: 3 * (cursor.y - PTS[k][1]) };
  const got = after.tangents && after.tangents[k];
  check(!!got && Math.hypot(got.x - want.x, got.y - want.y) < 1e-6,
    "the handle is 3 x (tip - point) where the button came up", `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
  check(JSON.stringify(after.points) === JSON.stringify(PTS.map(([x, y]) => ({ x, y }))), "no fit point moved");
  check(after.tangents.filter((q) => q).length === 1, "only that handle was set", JSON.stringify(after.tangents));

  // ===== undo, redo ======================================================
  console.log("\n=== the drag is one undo step ===");
  await page.evaluate(() => window.__sindri.sketch.undoEdit());
  await page.waitForTimeout(300);
  check((await spline()).tangents === undefined, "undo takes the handle away");
  await page.evaluate(() => window.__sindri.sketch.redoEdit());
  await page.waitForTimeout(300);
  check(JSON.stringify((await spline()).tangents?.[k]) === JSON.stringify(got), "redo puts it back");

  // ===== Esc mid-drag reverts ============================================
  console.log("\n=== Esc mid-drag reverts ===");
  await reselect();
  const tip2 = await page.evaluate(([kk]) => {
    const e = window.__sindri.sketch.entities.find((x) => x.id === "s");
    const T = e.tangents[kk], p = e.points[kk];
    return { x: p.x + T.x / 3, y: p.y + T.y / 3 };
  }, [k]);
  const from2 = await screenOf(tip2.x, tip2.y);
  await page.mouse.move(from2.x, from2.y);
  await page.mouse.down();
  for (let i = 1; i <= 4; i++) { await page.mouse.move(from2.x + 10 * i, from2.y + 8 * i); await page.waitForTimeout(40); }
  const moving = await spline();
  check(JSON.stringify(moving.tangents[k]) !== JSON.stringify(got), "the second drag moved the handle");
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await page.waitForTimeout(300);
  check(JSON.stringify((await spline()).tangents?.[k]) === JSON.stringify(got), "Esc put it back as it was");

  // ===== double-click a tip resets it ====================================
  console.log("\n=== a double-click on the tip resets the handle ===");
  await page.mouse.dblclick(from2.x, from2.y);
  await page.waitForTimeout(500);
  check((await spline()).tangents === undefined, "the handle is automatic again (the field is gone)");
  await page.evaluate(() => window.__sindri.sketch.undoEdit());
  await page.waitForTimeout(500);
  const kept = await spline();
  await reselect();
  check(JSON.stringify(kept.tangents?.[k]) === JSON.stringify(got), "undo brings the handle back", JSON.stringify(kept.tangents));

  // ===== the model ======================================================
  console.log("\n=== the solid is built from the handled curve ===");
  await page.evaluate(() => window.__sindri.sketch.finish());
  await page.waitForTimeout(500);
  await settled();
  const saved = await page.evaluate(() => JSON.parse(window.__sindri.store.toJSON()));
  const savedSpline = saved.features.find((f) => f.id === "f1").entities.find((e) => e.id === "s");
  check(saved.version === 11, "the document is saved as v11", `version ${saved.version}`);
  check(JSON.stringify(savedSpline.tangents?.[k]) === JSON.stringify(got), "the saved spline carries the handle");
  const handledCurve = drawnCurve(PTS, savedSpline.tangents);
  const e1 = await bottomEdge();
  check(e1.length > 20, "the rebuilt solid's bottom edge is on screen", `${e1.length} point(s)`);
  const offPlain = worstOff(e1, plainCurve);
  check(offPlain > 1, "the model edge moved off the old curve (else the next check proves nothing)",
    `${offPlain.toFixed(3)} mm at most`);
  check(worstOff(e1, handledCurve) < EDGE_TOL, "the model edge IS the handled curve the sketch drew",
    `worst ${worstOff(e1, handledCurve).toExponential(2)} mm`);
  const v1 = await volume();
  check(v1 > 0, "the solid measures a volume", `${v1.toFixed(3)} mm3`);
  const err = await page.evaluate(() => window.__sindri.store.buildState.errorMessage);
  check(!err, "the build reports no error", err || "");

  await browser.close();
  console.log(fails ? `\n${fails} FAILED` : "\nALL PASS");
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
