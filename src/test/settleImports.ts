// Vitest setup: let background imports land before a test file is torn down.
//
// Opening a document starts its notices with `void import(...)` (io/files.ts),
// which no test awaits. On a slow runner such an import landed after the last
// test of its file, and vitest failed a run in which every test had passed
// ("Cannot load ... after the environment was torn down").
import { afterAll, vi } from "vitest";

afterAll(async () => {
  await vi.dynamicImportSettled();
});
