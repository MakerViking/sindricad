import { defineConfig } from "vitest/config";

// Headless unit tests only (no DOM/Tauri APIs mocked yet) — scope to src/**/*.test.ts
// so vitest doesn't try to walk node_modules or the sidecar's Python tests.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    globals: false,
    // Pins navigator.language to "en" before any test file imports i18n, so
    // the result of a run does not depend on the OS language (see the file).
    setupFiles: ["src/test/pinLocale.ts", "src/test/settleImports.ts"],
    // Vitest stubs CSS out by default, and the stub for `styles.css?raw` is an
    // EMPTY STRING, not an error. A test that reads the stylesheet as text then
    // asserts against "" — every toContain fails and, far worse, every
    // not.toContain passes for the wrong reason. Processing CSS costs a few ms
    // and makes chromeLegibility.test.ts able to see the rules it checks.
    css: true,
    coverage: {
      // scope the report to the core-logic dirs (loop target #15). The large
      // interactive-UI / Tauri / ws files (sketchMode, overlay, client, files)
      // are e2e territory, not unit-testable, so they stay out of the denominator.
      provider: "v8",
      include: ["src/document/**", "src/sketch/**", "src/geometry/**", "src/io/**"],
      reporter: ["text-summary"],
    },
  },
});
