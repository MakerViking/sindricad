// H and V in a sketch: a dimension from the origin for what is selected.
//
// A tester's FreeCAD habit: select a point (or a line, or a circle), press H
// and it gets its horizontal distance from the origin, V its vertical one. The
// unit tests pin what SketchMode.originDimension adds against the real solver.
// What only a running app has is the seam in front of it: a real click that
// selects a point, a real keystroke through the keymap and main.ts's dispatch,
// the label that appears on the canvas, and Ctrl+Z taking it away again.
//
// Usage (from the repo root), with vite on 5173 (no sidecar geometry needed):
//   SC_TOKEN=<the sidecar token> node e2e/origin_dims_e2e.cjs
// SC_CHROME overrides the browser binary (CI uses /usr/bin/google-chrome);
// SC_URL overrides the dev-server origin, SC_PORT just the vite port.
const { chromium } = require("playwright-core");
const { guardPage } = require("./lib/page_guard.cjs");

let fails = 0;
const check = (ok, label, extra) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};
const near = (a, b, tol = 1e-6) => typeof a === "number" && Math.abs(a - b) <= tol;

// A slanted line to take a point from, and an upright one held vertical.
const DOC = {
  version: 8,
  parameters: {},
  features: [{
    id: "f1", type: "sketch", plane: "XY",
    entities: [
      { id: "e0", type: "line", x1: 10, y1: 20, x2: 40, y2: 30 },
      { id: "e1", type: "line", x1: 70, y1: 0, x2: 70, y2: 30 },
    ],
    constraints: [{ type: "vertical", line: "e1" }],
  }],
};

(async () => {
  const executablePath = process.env.SC_CHROME || "/usr/bin/chromium";
  const origin = process.env.SC_URL || `http://localhost:${process.env.SC_PORT || "5173"}`;
  const browser = await chromium.launch({
    ...(require("fs").existsSync(executablePath) ? { executablePath } : {}),
    // WebGL2 is MANDATORY — the Viewport constructor throws without it.
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"],
  });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  guardPage(page);
  const token = process.env.SC_TOKEN ? `?token=${process.env.SC_TOKEN}` : "";
  await page.goto(`${origin}/${token}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!window.__sindri, null, { timeout: 30000 });
  await page.keyboard.press("Escape"); // dismiss the welcome modal
  await page.waitForTimeout(400);

  await page.evaluate((d) => {
    const s = window.__sindri;
    if (s.sketch.active) s.sketch.finish(false);
    s.store.loadDocument(d);
  }, DOC);
  await page.waitForTimeout(600);
  await page.evaluate(() => window.__sindri.sketch.enter("XY", window.__sindri.store, "f1"));
  await page.waitForFunction(() => window.__sindri.sketch.dof >= 0, null, { timeout: 20000 });
  await page.evaluate(() => window.__sindri.sketch.setTool("select"));
  await page.waitForTimeout(500);

  const scr = (x, y) => page.evaluate(([x, y]) => {
    const s = window.__sindri;
    return s.viewport.projectToScreen(s.sketch.plane.to3D(x, y));
  }, [x, y]);
  // The sketch opens square to its plane around the origin, and at the opening
  // zoom the floating sketch palette sits over this geometry, where a click
  // would go to the palette instead. Zoom out (programmatically: a synthetic
  // wheel that lands on the wrong element is swallowed) until every point this
  // file clicks is over the canvas itself.
  const onCanvas = (pts) => page.evaluate((ps) => {
    const s = window.__sindri;
    return ps.every(([x, y]) => {
      const p = s.viewport.projectToScreen(s.sketch.plane.to3D(x, y));
      // the canvas, or a dimension badge drawn over it (they forward presses
      // to the sketch); never the palette, the prompt or the chrome around
      const el = document.elementFromPoint(p.x, p.y);
      return !!el && !!el.closest("#viewport") && !el.closest("#palette, #prompt")
        && (el.tagName === "CANVAS" || !!el.closest(".sketch-dim"));
    });
  }, pts);
  const CLICKED = [[40, 30], [70, 15]];
  for (let i = 0; i < 12 && !(await onCanvas(CLICKED)); i++) {
    await page.evaluate(() => { window.__sindri.viewport.rig.zoomBy(1.35); window.__sindri.viewport.requestRender(); });
    await page.waitForTimeout(250);
  }
  const hits = await page.evaluate((ps) => ps.map(([x, y]) => {
    const s = window.__sindri;
    const p = s.viewport.projectToScreen(s.sketch.plane.to3D(x, y));
    const el = document.elementFromPoint(p.x, p.y);
    return el ? `${el.tagName}.${el.className}` : null;
  }), CLICKED);
  check(await onCanvas(CLICKED), "the points this file clicks are over the canvas", JSON.stringify(hits));
  const state = () => page.evaluate(() => {
    const s = window.__sindri.sketch;
    return {
      sel: [...s.selectedIds],
      cons: s.constraints.map((c) => ({ ...c })),
      ents: s.entities.filter((e) => !e.id.startsWith("__")).map((e) => ({ ...e })),
    };
  });
  const p2l = (cons) => cons.filter((c) => c.type === "p2lDistance");
  const labels = () => page.evaluate(() => {
    const vp = document.getElementById("viewport").getBoundingClientRect();
    return [...document.querySelectorAll(".sketch-dim")]
      .filter((el) => getComputedStyle(el).visibility !== "hidden" && el.offsetWidth > 0)
      .map((el) => {
        const r = el.getBoundingClientRect();
        return {
          text: (el.textContent || "").trim(),
          inside: r.left >= vp.left && r.right <= vp.right && r.top >= vp.top && r.bottom <= vp.bottom,
        };
      });
  });

  console.log("\n=== a clicked point, H then V ===");
  const end = await scr(40, 30);
  await page.mouse.click(end.x, end.y);
  await page.waitForTimeout(300);
  const s0 = await state();
  check(JSON.stringify(s0.sel) === JSON.stringify(["e0@1"]), "the click selects the line's end point", JSON.stringify(s0.sel));

  await page.keyboard.press("h");
  await page.waitForTimeout(900); // the solve is async (pump + wasm)
  const s1 = await state();
  const h = p2l(s1.cons);
  check(h.length === 1 && h[0].e === "e0" && h[0].p === 1 && h[0].line === "__originY__" && near(h[0].value, 40, 1e-9),
    "H added the end point's horizontal distance from the origin, 40", JSON.stringify(h));
  check(JSON.stringify(s1.ents) === JSON.stringify(s0.ents), "and nothing moved", JSON.stringify(s1.ents));
  const l1 = await labels();
  check(l1.some((l) => /^40(\.0+)?(\s|$|mm)/.test(l.text) && l.inside), "its 40 label is on the canvas", JSON.stringify(l1));

  await page.keyboard.press("v");
  await page.waitForTimeout(900);
  const s2 = await state();
  const v = p2l(s2.cons).filter((c) => c.line === "__originX__");
  check(v.length === 1 && v[0].e === "e0" && v[0].p === 1 && near(v[0].value, 30, 1e-9),
    "V added its vertical distance, 30", JSON.stringify(v));

  await page.keyboard.press("h");
  await page.waitForTimeout(600);
  const s3 = await state();
  check(p2l(s3.cons).length === 2, "H again adds no second copy", JSON.stringify(p2l(s3.cons)));

  console.log("\n=== Ctrl+Z ===");
  await page.keyboard.press("Control+z");
  await page.waitForTimeout(700);
  const s4 = await state();
  check(p2l(s4.cons).length === 1 && p2l(s4.cons)[0].line === "__originY__",
    "one undo takes away the V dimension and keeps the H one", JSON.stringify(p2l(s4.cons)));

  console.log("\n=== an upright line ===");
  await page.keyboard.press("Escape"); // clear the selection
  await page.waitForTimeout(200);
  const mid = await scr(70, 15);
  await page.mouse.click(mid.x, mid.y);
  await page.waitForTimeout(300);
  const s5 = await state();
  check(JSON.stringify(s5.sel) === JSON.stringify(["e1"]), "the click selects the upright line", JSON.stringify(s5.sel));
  await page.keyboard.press("h");
  await page.waitForTimeout(900);
  const s6 = await state();
  const lineDim = p2l(s6.cons).filter((c) => c.e === "e1" || c.line === "e1");
  check(lineDim.length === 1 && near(lineDim[0].value, 70, 1e-9) && [lineDim[0].e, lineDim[0].line].includes("__originY__"),
    "H is the line's distance from the vertical axis, 70", JSON.stringify(lineDim));
  check(!s6.cons.some((c) => c.type === "parallel"), "with no parallel on top of its Vertical", JSON.stringify(s6.cons));
  const over = await page.evaluate(() => [...window.__sindri.sketch.overIdx]);
  check(over.length === 0, "and nothing amber", JSON.stringify(over));

  await browser.close();
  console.log(fails ? `\n${fails} check(s) FAILED` : "\nall checks passed");
  process.exit(fails ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
