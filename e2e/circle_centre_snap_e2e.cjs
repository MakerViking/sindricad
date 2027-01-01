// A circle drawn with its centre snapped onto a point stays on that point.
//
// GitHub #85 (Doug, 0.1.277): in one sketch the centre circle and the arc
// round the same centre were off the origin by 0.535 mm, in the other they
// were on it. The Circle tool's first click places the centre, and the snap
// put it exactly on the origin, a point or an arc's centre, but nothing
// recorded the join: snapCoincidences had no circle branch, so the circle only
// LOOKED attached and any later solve could slide it away. Lines, arcs,
// rectangles and points already got their join.
//
// Driven with real clicks, because the join is decided from what the cursor
// snapped to, which only a real pointer path produces. The effect checked is
// the one the user sees: move what the circle was drawn on, and the circle
// comes along.
//
// Usage (from the repo root), with vite serving the app:
//   SC_TOKEN=<the sidecar token> SC_URL=http://localhost:5173 node e2e/circle_centre_snap_e2e.cjs
// SC_CHROME overrides the browser binary (CI uses /usr/bin/google-chrome).
const { chromium } = require("playwright-core");
const { guardPage } = require("./lib/page_guard.cjs");

const TOKEN = process.env.SC_TOKEN;
const URL = process.env.SC_URL || "http://localhost:5173";

let fails = 0;
const check = (ok, label, extra) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

// an arc centred on (0,10), radius 10, through (0,0); and a lone point
const DOC = {
  version: 5, parameters: {},
  features: [{
    id: "f1", type: "sketch", plane: "XY",
    entities: [
      { id: "a1", type: "arc", x1: -10, y1: 10, x2: 10, y2: 10, mx: 0, my: 0 },
      { id: "p1", type: "point", x: 30, y: 10 },
    ],
    constraints: [],
  }],
};

(async () => {
  const executablePath = process.env.SC_CHROME || "/usr/bin/chromium";
  const browser = await chromium.launch({
    ...(require("fs").existsSync(executablePath) ? { executablePath } : {}),
    // WebGL2 is MANDATORY — the Viewport constructor throws without it.
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"],
  });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  guardPage(page);

  // a dev server sharing its dependency cache can answer the first load with a
  // 504 while it re-optimises; reload rather than fail
  let live = false;
  for (let i = 0; i < 4 && !live; i++) {
    await page.goto(`${URL}/${TOKEN ? `?token=${TOKEN}` : ""}`, { waitUntil: "domcontentloaded" });
    live = await page.waitForFunction(() => !!window.__sindri, null, { timeout: 20000 })
      .then(() => true, () => false);
  }
  if (!live) { console.error("the app never came up"); process.exit(1); }
  await page.keyboard.press("Escape"); // the welcome modal
  await page.waitForTimeout(400);

  await page.evaluate((d) => window.__sindri.store.loadDocument(d), DOC);
  await page.waitForTimeout(700);
  await page.evaluate(() => {
    const s = window.__sindri;
    s.sketch.enter("XY", s.store, "f1");
    // about the origin (an empty box): Fit frames the drawing itself, which
    // leaves its rightmost point under the sketch palette
    s.viewport.rig.fit(s.sketch.drawnBox().makeEmpty(), true);
  });
  await page.waitForTimeout(1500); // camera settle + the first solve

  const screenOf = (x, y) => page.evaluate(([px, py]) => {
    const s = window.__sindri;
    const p = s.viewport.projectToScreen(s.sketch.plane.to3D(px, py));
    return { x: Math.round(p.x), y: Math.round(p.y) };
  }, [x, y]);
  const ent = (id) => page.evaluate(
    (i) => JSON.parse(JSON.stringify(window.__sindri.sketch.entities.find((e) => e.id === i) ?? null)),
    id,
  );
  /** a click the way a hand makes one: arrive, hover, press */
  const click = async (p) => {
    await page.mouse.move(p.x - 3, p.y - 2);
    await page.waitForTimeout(80);
    await page.mouse.move(p.x, p.y);
    await page.waitForTimeout(150);
    await page.mouse.down();
    await page.mouse.up();
    await page.waitForTimeout(250);
  };
  /** Circle tool: centre click, rim click. Returns the circle it made. */
  const drawCircle = async (cx, cy, r) => {
    await page.evaluate(() => window.__sindri.sketch.setTool("circle"));
    const n = await page.evaluate(() => window.__sindri.sketch.entities.length);
    await click(await screenOf(cx, cy));
    await click(await screenOf(cx + r, cy));
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    return page.evaluate((k) => JSON.parse(JSON.stringify(window.__sindri.sketch.entities[k] ?? null)), n);
  };
  const drag = async (from, to) => {
    await page.evaluate(() => window.__sindri.sketch.setTool("select"));
    await page.mouse.move(from.x, from.y);
    await page.waitForTimeout(150);
    await page.mouse.down();
    const N = 6;
    for (let i = 1; i <= N; i++) {
      await page.mouse.move(from.x + ((to.x - from.x) * i) / N, from.y + ((to.y - from.y) * i) / N);
      await page.waitForTimeout(120);
    }
    await page.waitForTimeout(500);
    await page.mouse.up();
    await page.waitForTimeout(900); // the release solve
  };
  const near = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

  // 1. centred on the arc's centre, then the arc moves: the circle must follow
  const onArc = await drawCircle(0, 10, 4);
  check(!!onArc && onArc.type === "circle" && near(onArc, { x: 0, y: 10 }) < 1e-6,
    "the circle tool drew a circle on the arc's centre", JSON.stringify(onArc));
  const arcBefore = await ent("a1");
  // grab the arc on its curve, away from the origin that sits on its middle
  await drag(await screenOf(7.0711, 2.9289), await screenOf(13, 6));
  const arcAfter = await ent("a1");
  const moved = Math.hypot(arcAfter.mx - arcBefore.mx, arcAfter.my - arcBefore.my);
  check(moved > 1, "the drag moved the arc", `by ${moved.toFixed(3)} mm`);
  // the arc's centre, from its three points
  const centre = (a) => {
    const ax = a.x1, ay = a.y1, bx = a.mx, by = a.my, cx = a.x2, cy = a.y2;
    const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
    const ux = ((ax * ax + ay * ay) * (by - cy) + (bx * bx + by * by) * (cy - ay) + (cx * cx + cy * cy) * (ay - by)) / d;
    const uy = ((ax * ax + ay * ay) * (cx - bx) + (bx * bx + by * by) * (ax - cx) + (cx * cx + cy * cy) * (bx - ax)) / d;
    return { x: ux, y: uy };
  };
  const circAfter = await ent(onArc.id);
  const gap = near(circAfter, centre(arcAfter));
  check(gap < 1e-6, "the circle is still centred on the arc after the arc moved",
    `centres ${gap.toFixed(4)} mm apart`);

  // 2. centred on a lone point, then the point moves: the circle must follow
  const onPoint = await drawCircle(30, 10, 3);
  check(!!onPoint && near(onPoint, { x: 30, y: 10 }) < 1e-6, "the circle tool drew a circle on the point", JSON.stringify(onPoint));
  await drag(await screenOf(30, 10), await screenOf(36, 14));
  const p1 = await ent("p1");
  const c2 = await ent(onPoint.id);
  check(near(p1, { x: 30, y: 10 }) > 1, "the drag moved the point", JSON.stringify(p1));
  check(near(c2, p1) < 1e-6, "the circle is still centred on the point after the point moved",
    `centres ${near(c2, p1).toFixed(4)} mm apart`);

  // 3. centred on the origin: joined to it, so nothing can slide it off
  const onOrigin = await drawCircle(0, 0, 3);
  const joined = await page.evaluate((id) => window.__sindri.sketch.constraints.some((c) =>
    c.type === "coincident" && ((c.e1 === "__origin__" && c.e2 === id) || (c.e2 === "__origin__" && c.e1 === id))), onOrigin.id);
  check(joined, "a circle centred on the origin is joined to the origin");

  await browser.close();
  console.log(fails ? `\n${fails} FAILED` : "\nall passed");
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
