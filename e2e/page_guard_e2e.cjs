// The gate on page exceptions itself: a spec whose own checks all pass must
// still exit 1 when the page threw. Each case is a child process running this
// file, because what is under test is the exit code CI reads.
//
// Usage (no vite, no sidecar):  node e2e/page_guard_e2e.cjs
const { chromium } = require("playwright-core");
const { spawnSync } = require("child_process");
const fs = require("fs");
const { guardPage } = require("./lib/page_guard.cjs");

const CHROME = process.env.SC_CHROME || "/usr/bin/chromium";

// name -> [script in the page, the spec's own exit code, wanted exit code, allow]
const CASES = {
  "a quiet page passes": ["1", 0, 0],
  "an uncaught error fails": ["setTimeout(() => { throw new Error('boom'); })", 0, 1],
  "an unhandled rejection fails": ["Promise.reject(new Error('boom'))", 0, 1],
  "a spec's own exit code is kept": ["setTimeout(() => { throw new Error('boom'); })", 2, 2],
  "an exception the spec allows passes": ["setTimeout(() => { throw new Error('boom'); })", 0, 0, /boom/],
  "ResizeObserver noise passes": ["setTimeout(() => { throw new Error('ResizeObserver loop limit exceeded'); })", 0, 0],
  "console.error alone passes": ["console.error('boom')", 0, 0],
};

async function child(name) {
  const [script, exit, , allow] = CASES[name];
  const browser = await chromium.launch({
    ...(fs.existsSync(CHROME) ? { executablePath: CHROME } : {}),
    args: ["--no-sandbox"],
  });
  const page = await browser.newPage();
  guardPage(page, allow ? { allow: [allow] } : {});
  await page.setContent(`<script>${script}</script>`);
  await page.waitForTimeout(300);
  await browser.close();
  process.exit(exit);
}

if (process.argv[2]) {
  child(process.argv[2]).catch((e) => { console.error(e); process.exit(3); });
} else {
  let fails = 0;
  for (const [name, [, , want]] of Object.entries(CASES)) {
    const r = spawnSync(process.execPath, [__filename, name], { encoding: "utf8" });
    const ok = r.status === want;
    if (!ok) fails++;
    console.log(`  ${ok ? "PASS" : "FAIL"}  ${name} (exit ${r.status}, want ${want})`);
    if (!ok) console.log(r.stdout + r.stderr);
  }
  console.log(fails ? `\n${fails} FAILED` : "\nall passed");
  process.exit(fails ? 1 : 0);
}
