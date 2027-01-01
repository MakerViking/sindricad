// Plane Through 3 Points, Plane Through 2 Edges and a Plane at Angle about two
// points (GH #64), entered where the user enters: the ribbon's buttons, then
// real clicks on a box's corners and edges and on a sketch's points.
//
// Read back: the stored feature (points and edges by fingerprint or by sketch
// entity, never by position), where the rebuild placed it, and that it follows
// when the box grows and when the sketch moves. Then two skew edges: refused,
// in words, with the tool still waiting for a second edge.
//
// Needs vite AND a sidecar (every check reads a rebuilt plane).
// Usage (from the repo root), on side ports:
//   SC_TOKEN=<token> SC_URL=http://localhost:5184 node e2e/plane_through_e2e.cjs
const { chromium } = require("playwright-core");
const { guardPage } = require("./lib/page_guard.cjs");
const fs = require("fs");

const TOKEN = process.env.SC_TOKEN || "none";
const URL = process.env.SC_URL || "http://localhost:5173";

let fails = 0;
const check = (ok, label, extra) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

// A 40 x 40 box centred on the origin, `H` tall, and a sketch on XY with a line
// well clear of it.
const H = 30;
const DOC = {
  version: 7, paramDefs: {}, parameters: {},
  features: [
    { id: "b1", type: "box", length: 40, width: 40, height: H },
    { id: "s1", type: "sketch", plane: "XY", entities: [{ id: "ln", type: "line", x1: 40, y1: -60, x2: 70, y2: -60 }] },
  ],
};
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const off = (p, pl) => Math.abs(dot([p[0] - pl.origin[0], p[1] - pl.origin[1], p[2] - pl.origin[2]], pl.normal));
const onPlane = (pts, pl) => !!pl && Math.max(...pts.map((p) => off(p, pl))) < 1e-6;

(async () => {
  const executablePath = process.env.SC_CHROME || "/usr/bin/chromium";
  const browser = await chromium.launch({
    ...(fs.existsSync(executablePath) ? { executablePath } : {}),
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"],
  });
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  guardPage(page);
  await page.goto(`${URL}/?` + new URLSearchParams({ token: TOKEN }), { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!window.__sindri, null, { timeout: 30000 });
  await page.keyboard.press("Escape"); // the welcome modal is part of toolBusy()
  await page.waitForTimeout(400);

  await page.evaluate(() => {
    window.__settles = 0;
    window.__sindri.store.onBuild((s) => { if (!s.building) window.__settles++; });
  });
  const settle = async (act) => {
    const before = await page.evaluate(() => window.__settles);
    await act();
    await page.waitForFunction(
      (b) => window.__settles > b && !window.__sindri.store.buildState.building,
      before, { timeout: 30000 },
    ).catch(() => console.log("  (warning: no rebuild settled within the timeout)"));
    await page.waitForTimeout(500);
  };
  await settle(() => page.evaluate((d) => window.__sindri.store.loadDocument(d), DOC));
  // the front-left-above view, far enough out for the sketch line too
  await page.evaluate(() => {
    const vp = window.__sindri.viewport;
    vp.setStandardView("iso");
    const g = vp.scene.planes.XY.geometry;
    g.computeBoundingBox();
    const box = new g.boundingBox.constructor();
    box.min.set(-45, -80, -25);
    box.max.set(75, 45, 25);
    vp.rig.fit(box, true);
  });
  await page.waitForTimeout(1500);
  if (process.env.SC_SHOT) await page.screenshot({ path: process.env.SC_SHOT });

  /** The pixel of world point `w`, when it is bare canvas. */
  const pixel = (w) => page.evaluate((w) => {
    const vp = window.__sindri.viewport;
    const V = vp.scene.planes.XY.position.constructor;
    const s = vp.projectToScreen(new V(...w));
    const x = Math.round(s.x), y = Math.round(s.y);
    return document.elementFromPoint(x, y) === vp.domElement ? { x, y } : null;
  }, w);
  const click = async (w) => {
    const p = await pixel(w);
    if (!p) { check(false, "the pick is on bare canvas", JSON.stringify(w)); return; }
    await page.mouse.move(p.x, p.y);
    await page.waitForTimeout(120);
    await page.mouse.down();
    await page.mouse.up();
    await page.waitForTimeout(600); // a body edge asks the sidecar for its fingerprint
  };
  const prompt = () => page.evaluate(() => document.querySelector("#prompt, .prompt")?.textContent ?? "");
  const ribbon = async (action) => {
    // the three are one split button: its face is the last one used, the others
    // are in the list its arrow opens
    await page.evaluate((a) => {
      if (!document.querySelector(`[data-action="${a}"]`)) {
        [...document.querySelectorAll(".ribbon-split")]
          .find((w) => /^plane-/.test(w.querySelector(".ribbon-btn").dataset.action)).querySelector(".ribbon-split-arrow").click();
      }
      document.querySelector(`[data-action="${a}"]`).click();
    }, action);
    await page.waitForTimeout(300);
  };
  const last = () => page.evaluate(() => {
    const { store } = window.__sindri;
    const f = store.document.features.at(-1);
    const r = store.buildState.result;
    return {
      n: store.document.features.length, f, at: r?.planes?.[f.id] ?? null, busy: window.__sindri.toolBusy(),
      errors: (r?.errors ?? []).concat(r?.featureErrors ?? []).map((e) => e.message),
      notes: (r?.diagnostics ?? []).map((d) => d.reason),
    };
  });
  const planeOf = (id) => page.evaluate((id) => window.__sindri.store.buildState.result?.planes?.[id] ?? null, id);
  const setHeight = (h) => settle(() => page.evaluate((h) => window.__sindri.store.updateFeature("b1", { height: h }), h));

  // which vertical corner faces the camera in the standard iso view
  const near = await page.evaluate(() => {
    const d = window.__sindri.viewport.camera.position;
    return [Math.sign(d.x) * 20, Math.sign(d.y) * 20];
  });
  const [X, Y] = near;
  const T = H / 2;

  console.log("\n=== Plane Through 3 Points: two corners and a sketch point ===");
  await ribbon("plane-3-points");
  console.log("  prompt:", await prompt());
  await click([X, -Y, T]);
  await click([-X, Y, T]);
  await settle(() => click([40, -60, 0]));
  let m = await last();
  check(m.n === 3 && m.f.type === "datumPlane", "one plane was added", JSON.stringify(m.f));
  const kinds = (m.f.throughPoints ?? []).map((r) => r.kind);
  check(JSON.stringify(kinds) === '["vertex","vertex","sketchPoint"]', "it names two corners and a sketch point", JSON.stringify(kinds));
  check((m.f.throughPoints ?? []).every((r) => r.kind !== "vertex" || r.edge.by === "match"), "each corner by its edge's fingerprint");
  check(onPlane([[X, -Y, T], [-X, Y, T], [40, -60, 0]], m.at), "the rebuilt plane goes through all three", JSON.stringify(m.at));
  check(!m.busy && !m.errors.length && !m.notes.length, "nothing armed, no error, no note", JSON.stringify([m.errors, m.notes]));
  const three = m.f.id;

  console.log("\n=== Plane Through 2 Edges: two edges of the top that are parallel ===");
  await ribbon("plane-2-edges");
  await click([X, 0, T]);
  await settle(() => click([-X, 4, T]));
  m = await last();
  check(m.n === 4 && m.f.throughLines?.every((r) => r.kind === "edge" && r.edge.by === "match"), "it names two edges by fingerprint", JSON.stringify(m.f));
  check(onPlane([[X, 20, T], [X, -20, T], [-X, 20, T]], m.at), "the rebuilt plane is the top", JSON.stringify(m.at));
  const two = m.f.id;

  console.log("\n=== Plane at Angle about two corners: a diagonal of the top ===");
  await ribbon("plane-angle");
  await click([X, -Y, T]);
  await click([-X, Y, T]);
  await settle(() => click([X / 4, Y / 2, T])); // the top face, off its middle
  m = await last();
  check(m.n === 5 && m.f.hinge?.kind === "points" && m.f.angle === 90, "it turns about two points, at 90 degrees", JSON.stringify(m.f.hinge?.kind));
  check(onPlane([[X, -Y, T], [-X, Y, T]], m.at) && Math.abs(m.at.normal[2]) < 1e-6, "it stands square to the top on the diagonal", JSON.stringify(m.at));
  const angle = m.f.id;

  console.log("\n=== they follow ===");
  await setHeight(H + 12);
  const T2 = T + 6;
  check(onPlane([[X, -Y, T2], [-X, Y, T2], [40, -60, 0]], await planeOf(three)), "3 points: the box grew", JSON.stringify(await planeOf(three)));
  check(onPlane([[X, 20, T2], [-X, 20, T2], [X, -20, T2]], await planeOf(two)), "2 edges: the box grew", JSON.stringify(await planeOf(two)));
  check(onPlane([[X, -Y, T2], [-X, Y, T2]], await planeOf(angle)), "two-point hinge: the box grew");
  m = await last();
  check(!m.errors.length && !m.notes.length, "no error and no note after it", JSON.stringify([m.errors, m.notes]));
  await settle(() => page.evaluate(() => {
    const { store } = window.__sindri;
    const s = store.document.features.find((f) => f.id === "s1");
    store.updateFeature("s1", { entities: [{ ...s.entities[0], y1: -80 }] });
  }));
  check(onPlane([[X, -Y, T2], [-X, Y, T2], [40, -80, 0]], await planeOf(three)), "3 points: the sketch point moved");

  console.log("\n=== control: two skew edges ===");
  const n = (await last()).n;
  await ribbon("plane-2-edges");
  await click([X, -Y / 4, T2]); // along Y, on top
  const before = await page.evaluate(() => document.querySelectorAll(".toast").length);
  // along X at the bottom of the side facing the camera: neither parallel nor meeting
  await click([X / 4, Y, -T2]);
  const after = await page.evaluate(() => ({
    n: window.__sindri.store.document.features.length, busy: window.__sindri.toolBusy(),
    toasts: [...document.querySelectorAll(".toast")].map((e) => e.textContent),
  }));
  check(after.n === n, "no plane is made", `features ${n} -> ${after.n}`);
  check(after.busy && after.toasts.length > before, "it says why and waits for another edge", JSON.stringify(after.toasts.slice(-1)));
  await page.keyboard.press("Escape");
  check(!(await page.evaluate(() => window.__sindri.toolBusy())), "Escape ends the tool");
  if (process.env.SC_SHOT) await page.screenshot({ path: process.env.SC_SHOT.replace(".png", "-end.png") });

  // A line under 16 px is within a point's reach of its ends all along; its
  // middle has to pick the line, and its ends still the corners.
  console.log("\n=== Plane at Angle on an edge and a line that are short on screen ===");
  await settle(() => page.evaluate((d) => window.__sindri.store.loadDocument(d), {
    version: 7, paramDefs: {}, parameters: {},
    features: [
      { id: "b1", type: "box", length: 80, width: 80, height: 2 },
      { id: "s1", type: "sketch", plane: "XY", entities: [{ id: "ln", type: "line", x1: X * 2.6, y1: Y, x2: X * 2.6, y2: Y * 1.12 }] },
    ],
  }));
  await page.waitForTimeout(1500); // the camera comes to rest
  const px = async (a, b) => { const [p, q] = [await pixel(a), await pixel(b)]; return p && q ? Math.hypot(p.x - q.x, p.y - q.y) : NaN; };
  const C = [2 * X, 2 * Y];
  const edgePx = await px([...C, -1], [...C, 1]), linePx = await px([X * 2.6, Y, 0], [X * 2.6, Y * 1.12, 0]);
  check(edgePx >= 6 && edgePx < 16 && linePx >= 6 && linePx < 16, "both are 6 to 16 px long", JSON.stringify([edgePx, linePx]));
  await ribbon("plane-angle");
  const first = await prompt();
  await click([...C, 0]);
  const reference = await prompt();
  await page.keyboard.press("Escape");
  await ribbon("plane-angle");
  await click([...C, 1]);
  const second = await prompt();
  await page.keyboard.press("Escape");
  check(new Set([first, reference, second]).size === 3 && /second/.test(second) && !/second/.test(reference),
    "the edge's middle picks the edge, its end the corner", JSON.stringify([reference, second]));
  await ribbon("plane-angle");
  await settle(() => click([X * 2.6, Y * 1.06, 0]));
  m = await last();
  check(m.f.hinge?.kind === "sketchLine" && m.f.hinge.entity === "ln" && !m.errors.length, "the line's middle picks the line", JSON.stringify(m.f));

  await browser.close();
  console.log(fails ? `\n${fails} FAILED` : "\nALL PASS");
  process.exit(fails ? 1 : 0);
})();
