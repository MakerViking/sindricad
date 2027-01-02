// An engine that could not be launched at all, in a real browser.
//
// The shell fails to launch the sidecar before the page exists, so the
// `sidecar:died` event reaches nobody and there is no token to give. The app used
// to sit at "connecting to sidecar..." for good, with no toast. It must ask the
// shell (`sidecar_status`) and say what happened, once.
//
// A fake IPC floor plays the shell, so this needs vite but no sidecar:
//   SC_URL=http://localhost:5173 node e2e/engine_start_failure_e2e.cjs
// SC_CHROME overrides the browser binary.
const fs = require("fs");
const { chromium } = require("playwright-core");
const { guardPage } = require("./lib/page_guard.cjs");

const URL = process.env.SC_URL || "http://localhost:5173";
const CHROME = process.env.SC_CHROME
  || ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome-stable",
      "/opt/google/chrome/chrome"].find((p) => fs.existsSync(p));

let fails = 0;
const check = (ok, label, extra) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra !== undefined ? `  ${JSON.stringify(extra)}` : ""}`);
  if (!ok) fails++;
};

const CAUSE = "could not run python.exe: Access is denied. (os error 5)";

/** Runs in the page before any app script: a shell whose sidecar never started. */
function installFloor(cause) {
  let nextId = 1;
  const floor = { sockets: 0 };
  window.__floor = floor;
  const Real = window.WebSocket;
  window.WebSocket = class extends Real {
    constructor(url, protocols) {
      super(url, protocols);
      if (protocols === undefined) floor.sockets++; // vite names a protocol for its own
    }
  };
  localStorage.setItem("sindri.welcomeOnStartup", "false");
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
    transformCallback: () => nextId++,
    unregisterCallback() {},
    convertFileSrc: (p) => p,
    async invoke(cmd) {
      switch (cmd) {
        case "sidecar_token": throw "state not managed for field `state` on command `sidecar_token`";
        case "sidecar_status": return { kind: "startup_failure", cause, hint: "dllInit" };
        case "plugin:event|listen": return nextId++;
        case "plugin:window|is_maximized": return false;
        case "recovery_list": return [];
        default: return null;
      }
    },
  };
}

(async () => {
  const browser = await chromium.launch({
    ...(CHROME ? { executablePath: CHROME } : {}),
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"],
  });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  guardPage(page);
  await page.addInitScript(installFloor, CAUSE);
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!window.__sindri, null, { timeout: 60000 });

  const toast = page.locator(".toast", { hasText: "could not start" });
  await toast.first().waitFor({ timeout: 10000 }).catch(() => {});
  // longer than the first few reconnect delays: nothing may dial or repeat itself
  await page.waitForTimeout(3000);
  const texts = await toast.allInnerTexts();
  check(texts.length === 1, "one toast says the engine could not start", texts);
  check(texts.some((t) => t.includes("could not run python.exe")), "it carries the cause");
  check(texts.some((t) => t.includes("antivirus")), "it carries the hint");
  const status = await page.locator("#status").innerText();
  check(status.includes("not running"), "the status line does not promise a connection", status);
  const sockets = await page.evaluate(() => window.__floor.sockets);
  check(sockets === 0, "nothing dials an engine that is not there", sockets);

  if (process.env.SC_SHOT) await page.screenshot({ path: process.env.SC_SHOT });
  await browser.close();
  console.log(fails ? `${fails} FAILED` : "ALL PASS");
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
