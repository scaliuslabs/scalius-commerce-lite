// The recorder's end-to-end fixture (scripts/test-read-recorder.test.mjs): two test
// files (one fails on purpose) under the repository's setup, with Vitest's dependency records in a temporary cache.
import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

export default defineConfig({
  root: fileURLToPath(new URL("../../..", import.meta.url)),
  cacheDir: process.env.SCALIUS_FIXTURE_CACHE,
  test: {
    include: ["scripts/__fixtures__/test-reads/*.fixture.mjs"],
    setupFiles: [fileURLToPath(new URL("../../vitest-setup.mjs", import.meta.url))],
    experimental: { recordDependencies: true },
  },
});
