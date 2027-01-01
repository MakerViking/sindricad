// Midplane, entered where the user enters: the ribbon's Midplane action, then a
// real click on a curve of each of two sketches.
//
// Field report 81d6a239 (Doug, 0.1.277): "I want to construct a datum plane
// between sketch 17 and sketch 18, but I cannot find a way to do that." His
// Sketch17 sits on a side face of the part at x = 73.279 and Sketch18 on a
// construction plane 50.8 mm out from that face, so the plane he wanted is at
// x = 98.679, and it should move when either sketch does.
//
// The default document rebuilds that arrangement on a box. SC_DOC=<file> runs
// it on a saved document instead, with SC_SKETCHES=<id>,<id> naming the two
// sketches and SC_WANT=<x,y,z> the point the plane must pass through.
//
// Read back: the stored feature (a datumPlane with `between` naming the two
// SKETCHES, so it follows them) and, when a sidecar is connected, where the
// rebuild placed it. Then the second sketch's plane is moved and the rebuilt
// midplane must follow it.
//
// Usage (from the repo root), with vite and the sidecar on side ports:
//   SC_TOKEN=<token> SC_URL=http://localhost:5184 node e2e/midplane_e2e.cjs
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

const PX = (x) => ({ origin: [x, 0, 0], normal: [1, 0, 0], xdir: [0, 0, 1] });
const SIDE = { kind: "face", by: "nearest", point: [20, 0, 0], body: "body1" };
const square = (id) => [{ id, type: "rectangle", x: -6, y: -6, width: 12, height: 12 }];
// A 40 mm box (centred, so its +X face is at x = 20), a sketch on that face, a
// construction plane 50.8 mm out from it and a sketch on that: the plane
// halfway between the two sketches is at x = 45.4.
const BOX_DOC = {
  version: 7, paramDefs: {}, parameters: {},
  features: [
    { id: "b1", type: "box", length: 40, width: 40, height: 40 },
    { id: "s1", type: "sketch", plane: PX(20), face: SIDE, entities: square("r1") },
    { id: "d1", type: "datumPlane", plane: PX(20), face: SIDE, offset: 50.8 },
    { id: "s2", type: "sketch", plane: PX(70.8), planeId: "d1", entities: square("r2") },
  ],
};

const doc = process.env.SC_DOC ? JSON.parse(fs.readFileSync(process.env.SC_DOC, "utf8")) : BOX_DOC;
const [SK_A, SK_B] = (process.env.SC_SKETCHES || "s1,s2").split(",");
const WANT = (process.env.SC_WANT || "45.4,0,0").split(",").map(Number);
const MOVED_DATUM = process.env.SC_DOC ? null : "d1";

(async () => {
  const executablePath = process.env.SC_CHROME || "/usr/bin/chromium";
  const browser = await chromium.launch({
    ...(fs.existsSync(executablePath) ? { executablePath } : {}),
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  guardPage(page);
  await page.goto(`${URL}/?token=${TOKEN}`, { waitUntil: "domcontentloaded" });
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
      before, { timeout: 240000 },
    ).catch(() => console.log("  (warning: no rebuild settled within the timeout)"));
    await page.waitForTimeout(400);
  };
  const connected = await page.evaluate(() => !!window.__sindri.store.buildState);
  await settle(() => page.evaluate((d) => window.__sindri.store.loadDocument(d), doc));
  // Frame the two sketches, the way a user zooms until both are in view.
  await page.evaluate(([a, b]) => {
    const { overlay, viewport } = window.__sindri;
    viewport.setStandardView("iso");
    let box = null;
    for (const obj of overlay.committed.children) {
      if (obj.userData.sketchId !== a && obj.userData.sketchId !== b) continue;
      obj.traverse((o) => {
        for (const p of o.userData.pts ?? []) {
          if (!box && o.geometry?.computeBoundingBox) {
            o.geometry.computeBoundingBox();
            box = new o.geometry.boundingBox.constructor().makeEmpty();
          }
          box?.expandByPoint(p);
        }
      });
    }
    if (box && !box.isEmpty()) viewport.rig.fit(box.expandByScalar(10), true);
    else viewport.fitView();
  }, [SK_A, SK_B]);
  await page.waitForTimeout(1500);

  /** A pixel on one of sketch `id`'s curves that the model-view curve pick
   *  gives to THAT sketch (not hidden by a body, not nearer another sketch's
   *  curve) and that is bare canvas. */
  const curvePixel = (id) => page.evaluate((id) => {
    const { overlay, viewport } = window.__sindri;
    const project = (w) => viewport.projectToScreen(w);
    for (const obj of overlay.committed.children) {
      if (obj.userData.sketchId !== id) continue;
      const pts = [];
      obj.traverse((o) => {
        const st = o.userData.pts;
        if (st) pts.push(...st);
        else if (o.isLine) {
          const pos = o.geometry.getAttribute("position");
          for (let i = 0; i < pos.count; i++) pts.push({ x: pos.getX(i), y: pos.getY(i), z: pos.getZ(i) });
        }
      });
      for (let i = 0; i + 1 < pts.length; i++) {
        for (const f of [0.5, 0.3, 0.7]) {
          const a = pts[i], b = pts[i + 1];
          const w = { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, z: a.z + (b.z - a.z) * f };
          const s = project(w);
          const x = Math.round(s.x), y = Math.round(s.y);
          if (document.elementFromPoint(x, y) !== viewport.domElement) continue;
          const hit = overlay.committedCurveAt(x, y, project, 9, undefined, viewport.behindSurfaceAt(x, y));
          if (hit && hit.sketchId === id) return { x, y };
        }
      }
    }
    return null;
  }, id);

  const click = async (p) => {
    await page.mouse.move(p.x, p.y);
    await page.waitForTimeout(150);
    await page.mouse.down();
    await page.mouse.up();
    await page.waitForTimeout(600);
  };

  console.log(`\n=== Midplane between ${SK_A} and ${SK_B} ===`);
  const pa = await curvePixel(SK_A);
  const pb = await curvePixel(SK_B);
  check(!!pa && !!pb, "both sketches have a pickable curve on screen", JSON.stringify({ pa, pb }));
  if (!pa || !pb) { await browser.close(); process.exit(1); }

  const nBefore = await page.evaluate(() => window.__sindri.store.document.features.length);
  await page.evaluate(() => window.__sindri.handleAction("midplane"));
  await page.waitForTimeout(300);
  await click(pa);
  await settle(() => click(pb));
  const made = await page.evaluate((n) => {
    const fs = window.__sindri.store.document.features;
    const f = fs[fs.length - 1];
    const res = window.__sindri.store.buildState.result;
    return {
      added: fs.length - n, type: f.type, id: f.id, between: f.between ?? null, plane: f.plane,
      resolved: res?.planes?.[f.id] ?? null,
      errors: (res?.errors ?? []).filter((e) => e.feature_id === f.id).map((e) => e.message),
      busy: window.__sindri.toolBusy(),
    };
  }, nBefore);
  check(made.added === 1 && made.type === "datumPlane", "one construction plane was added", JSON.stringify({ added: made.added, type: made.type }));
  check(JSON.stringify(made.between) === JSON.stringify([{ sketch: SK_A }, { sketch: SK_B }]),
    "it names the two sketches it sits between", JSON.stringify(made.between));
  const near = (p, want) => Math.abs((p.origin[0] - want[0]) * p.normal[0] + (p.origin[1] - want[1]) * p.normal[1] + (p.origin[2] - want[2]) * p.normal[2]) < 1e-6;
  check(near(made.plane, WANT), "it sits halfway between them", JSON.stringify(made.plane));
  check(!made.busy, "the tool is finished, nothing is left armed");
  if (made.resolved) {
    check(near(made.resolved, WANT) && made.errors.length === 0, "the rebuild puts it there too", JSON.stringify({ r: made.resolved, e: made.errors }));
    if (MOVED_DATUM) {
      // the second sketch's plane moves out by 20 mm: the midplane follows by 10
      await settle(() => page.evaluate((id) => {
        const f = window.__sindri.store.document.features.find((x) => x.id === id);
        window.__sindri.store.updateFeature(id, { offset: f.offset + 20 });
      }, MOVED_DATUM));
      const moved = await page.evaluate((id) => window.__sindri.store.buildState.result?.planes?.[id] ?? null, made.id);
      check(!!moved && near(moved, [WANT[0] + 10, WANT[1], WANT[2]]), "and it follows when the second sketch's plane moves", JSON.stringify(moved));
    }
  } else {
    console.log("  (no sidecar connected: the rebuilt placement was not checked)");
  }

  console.log("\n=== control: two planes that are not parallel ===");
  const n2 = await page.evaluate(() => window.__sindri.store.document.features.length);
  await page.evaluate(() => window.__sindri.handleAction("midplane"));
  await page.waitForTimeout(300);
  const toastsBefore = await page.evaluate(() => document.querySelectorAll(".toast").length);
  // the XY and XZ quads, far from the model
  const basePx = (k) => page.evaluate((k) => {
    const vp = window.__sindri.viewport;
    const q = vp.scene.planes[k];
    q.updateMatrixWorld(true);
    q.geometry.computeBoundingBox();
    const bb = q.geometry.boundingBox;
    const fr = [-0.45, -0.35, -0.25, -0.15, 0.15, 0.25, 0.35, 0.45];
    for (const [fx, fy] of fr.flatMap((a) => fr.map((b) => [a, b]))) {
      const w = q.localToWorld(new q.position.constructor(fx * (bb.max.x - bb.min.x), fy * (bb.max.y - bb.min.y), 0));
      const s = vp.projectToScreen(w);
      const x = Math.round(s.x), y = Math.round(s.y);
      if (document.elementFromPoint(x, y) !== vp.domElement) continue;
      if (vp.pickFacePlane(x, y)) continue;
      const hit = vp.basePlaneHitAt(x, y);
      if (hit && hit.plane === k && !vp.datumHitAt(x, y)) return { x, y };
    }
    return null;
  }, k);
  const xy = await basePx("XY");
  const xz = await basePx("XZ");
  if (xy && xz) {
    await click(xy);
    await click(xz);
    const after = await page.evaluate(() => ({
      n: window.__sindri.store.document.features.length,
      busy: window.__sindri.toolBusy(),
      toasts: [...document.querySelectorAll(".toast")].map((t) => t.textContent),
    }));
    check(after.n === n2, "no plane is made from XY and XZ", `features ${n2} -> ${after.n}`);
    check(after.busy, "the tool still waits for a second pick");
    check(after.toasts.length > toastsBefore, "and says why", JSON.stringify(after.toasts.slice(-1)));
    await page.keyboard.press("Escape");
  } else {
    console.log("  (skipped: no clean pixel on both base planes)", JSON.stringify({ xy, xz }));
  }

  await browser.close();
  console.log(fails ? `\n${fails} FAILED` : "\nALL PASS");
  process.exit(fails ? 1 : 0);
})();
