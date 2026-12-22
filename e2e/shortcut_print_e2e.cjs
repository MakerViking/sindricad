// Printable keyboard shortcuts (Doug, 2026-12-22: "Is there a printable version
// of the Keyboard Shortcuts?"), checked in a real browser:
//   - the ? list has a Print... button, and pressing it is not taken as the
//     "any click closes the list" click
//   - Print hands window.print() a sheet holding the user's OWN keys (a rebind
//     made in Customize Shortcuts), and nothing else of the app is printed
//   - the sheet is never on screen, and it is gone after printing
//
// Usage: SC_TOKEN=<token> [SC_URL=...] [SC_CHROME=...] [SC_PDF=out.pdf] node e2e/shortcut_print_e2e.cjs
const { chromium } = require("playwright-core");

const TOKEN = process.env.SC_TOKEN;
const URL = process.env.SC_URL || "http://localhost:5173";
if (!TOKEN) { console.error("set SC_TOKEN"); process.exit(1); }

let fails = 0;
const check = (ok, label, extra) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? `  ${extra}` : ""}`);
  if (!ok) fails++;
};

(async () => {
  const executablePath = process.env.SC_CHROME || "/usr/bin/chromium";
  const browser = await chromium.launch({
    ...(require("fs").existsSync(executablePath) ? { executablePath } : {}),
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"],
  });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on("pageerror", (e) => { console.log("PAGEERROR:", e.message); errors.push(e.message); });
  // Fillet moved to Shift+G, as Help > Customize Shortcuts would store it.
  // (Top window only: an embedded frame may not touch storage at all.)
  await page.addInitScript(() => {
    if (window.top !== window) return;
    localStorage.setItem("sindricad.shortcuts.v1", JSON.stringify({ version: 1, overrides: { "m.fillet": { key: "g", shift: true } } }));
  });
  await page.goto(`${URL}/?token=${TOKEN}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!window.__sindri, null, { timeout: 30000 });
  await page.keyboard.press("Escape"); // the welcome screen
  await page.waitForTimeout(300);

  // window.print() would open a dialog nobody can answer here: record what the
  // page looks like at the moment it is called instead.
  await page.evaluate(() => {
    window.__prints = [];
    window.print = () => {
      const sheet = document.querySelector(".shortcut-print-sheet");
      window.__prints.push({
        printing: document.body.classList.contains("printing-shortcuts"),
        sheets: document.querySelectorAll(".shortcut-print-sheet").length,
        text: sheet ? sheet.innerText || sheet.textContent : "",
        onScreen: sheet ? getComputedStyle(sheet).display : "none",
      });
    };
  });

  await page.mouse.click(700, 450); // focus the app, not a field
  await page.keyboard.press("Shift+Slash"); // "?"
  await page.waitForSelector(".shortcut-hud", { timeout: 5000 });
  const btn = page.locator(".shortcut-hud-print");
  check((await btn.count()) === 1, "the ? list has a Print button", await btn.textContent().catch(() => ""));
  const hudText = await page.locator(".shortcut-hud-card").textContent();
  check(/Shift\+G/.test(hudText), "the ? list shows the rebound key");

  await btn.click();
  await page.waitForTimeout(300);
  const prints = await page.evaluate(() => window.__prints);
  check(prints.length === 1, "pressing Print calls the print dialog once", `calls=${prints.length}`);
  const p = prints[0] || {};
  check(p.printing && p.sheets === 1, "the sheet is in place when the dialog opens", JSON.stringify({ printing: p.printing, sheets: p.sheets }));
  check(p.onScreen === "none", "the sheet is not drawn on screen", p.onScreen);
  check(/SindriCAD keyboard shortcuts/.test(p.text || ""), "the sheet has its title");
  const filletLine = (p.text || "").includes("Shift+G");
  check(filletLine, "the sheet carries the user's own key (Shift+G), not the default");
  check(/Ctrl\+Z \/ Ctrl\+Y/.test(p.text || ""), "the always-on Ctrl keys are on it");
  check((await page.locator(".shortcut-hud").count()) === 0, "the ? list closes when printing starts");

  // What the paper gets: switch to print media while the sheet is up.
  await page.evaluate(() => { window.print = () => {}; });
  await page.evaluate(() => {
    document.body.classList.remove("printing-shortcuts");
    document.querySelectorAll(".shortcut-print-sheet").forEach((n) => n.remove());
  });
  await page.keyboard.press("Shift+Slash");
  await page.waitForSelector(".shortcut-hud");
  await page.locator(".shortcut-hud-print").click();
  await page.waitForTimeout(200);
  await page.emulateMedia({ media: "print" });
  const printed = await page.evaluate(() => {
    const shown = [...document.body.children].filter((el) => getComputedStyle(el).display !== "none");
    const sheet = document.querySelector(".shortcut-print-sheet");
    const cs = sheet && getComputedStyle(sheet);
    return { shown: shown.map((el) => el.className || el.tagName), color: cs?.color, rows: document.querySelectorAll(".shortcut-print-row").length };
  });
  check(printed.shown.length === 1 && printed.shown[0] === "shortcut-print-sheet", "on paper the sheet is the only thing", JSON.stringify(printed.shown));
  check(printed.color === "rgb(0, 0, 0)", "black ink", printed.color);
  check(printed.rows > 40, "every row is printed", `rows=${printed.rows}`);
  if (process.env.SC_PDF) {
    await page.pdf({ path: process.env.SC_PDF, format: "A4", printBackground: true });
    console.log(`wrote ${process.env.SC_PDF}`);
  }
  await page.emulateMedia({ media: "screen" });

  await page.evaluate(() => window.dispatchEvent(new Event("afterprint")));
  const after = await page.evaluate(() => ({
    sheets: document.querySelectorAll(".shortcut-print-sheet").length,
    printing: document.body.classList.contains("printing-shortcuts"),
  }));
  check(after.sheets === 0 && !after.printing, "the sheet is gone after printing", JSON.stringify(after));

  // the ? list still opens and closes as before
  await page.keyboard.press("Shift+Slash");
  await page.waitForSelector(".shortcut-hud");
  // the list arms its close-on-anything listeners one task after it opens (so
  // the ? that opened it does not close it); a click inside that gap is early
  await page.waitForTimeout(150);
  await page.mouse.click(100, 100);
  await page.waitForTimeout(200);
  check((await page.locator(".shortcut-hud").count()) === 0, "a click anywhere else still closes the ? list");

  check(errors.length === 0, "no page errors", errors.join(" | "));
  await browser.close();
  console.log(fails ? `\n${fails} FAILED` : "\nALL PASS");
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
