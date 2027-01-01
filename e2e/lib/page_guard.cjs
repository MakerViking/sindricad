// An uncaught exception in the page fails the spec.
//
// Most specs used to print "PAGEERROR: ..." and go on to exit 0, so the app
// could throw in CI and the release still went out green. guardPage() records
// every uncaught error, unhandled rejection and renderer crash of a page, and
// turns the process's exit code red at the very end, whatever the spec itself
// decided. It hooks the exit, so a spec cannot forget to ask for the verdict.
//
//   const page = await browser.newPage(...);
//   guardPage(page);                          // before the first goto
//   guardPage(page, { allow: [/some text/] }) // the spec causes this on purpose
//
// `allow` is for an exception the spec provokes itself. Never use it to get a
// real bug past the gate. console.error is printed but does not fail a spec:
// specs refuse connections and break sketches on purpose, and the app logs that.
//
// Exceptions inside an iframe count too. Outside Tauri the welcome screen frames
// the live tinkeratlas.com page, which loads only when vite is on port 5173. CI
// starts vite with VITE_TA_WELCOME_URL=about:blank to keep that site out of the
// verdict; do the same when you run the specs against 5173 by hand.

// The same noise src/diagnostics/breadcrumbs.ts ignores (isBenignBrowserNoise).
const BENIGN = [/ResizeObserver loop (limit exceeded|completed with undelivered notifications)/i];

const caught = [];

process.on("exit", (code) => {
  if (!caught.length) return;
  console.error(`\nFAILED: ${caught.length} uncaught page exception(s)`);
  for (const text of caught.slice(0, 5)) console.error(`  ${text}`);
  if (!code) process.exitCode = 1;
});

/** Returns the live list of this page's uncaught exceptions. */
module.exports.guardPage = (page, { allow = [] } = {}) => {
  const errors = [];
  const record = (text) => {
    if ([...BENIGN, ...allow].some((re) => re.test(text))) return;
    console.error("PAGEERROR:", text);
    errors.push(text);
    caught.push(text);
  };
  page.on("pageerror", (e) => record(e.stack || String(e)));
  page.on("crash", () => record("the page crashed"));
  page.on("console", (m) => { if (m.type() === "error") console.log("  console.error:", m.text().slice(0, 300)); });
  return errors;
};
