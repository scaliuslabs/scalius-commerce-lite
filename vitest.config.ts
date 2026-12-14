/**
 * Test tiers. `SCALIUS_TEST_TIER` selects what the suite holds:
 *
 *  - unset or `change`: the per-change suite (the pre-merge lane). Every proof stays; a proof that
 *    replays a deployed migration chain over populated rows, or walks extra seeds, runs one
 *    well-chosen case instead of all of them.
 *  - `release`: the same suite plus the deep tier (the release lane and the rulebook proof).
 *
 * A test joins the deep tier in one of two ways:
 *  1. Whole file: its path is in `DEEP_TESTS` below. The per-change suite does not collect it.
 *     (With `SCALIUS_TEST_PASS=serial` the per-change suite therefore collects nothing: the
 *     serial pass belongs to the release tier.)
 *  2. Inside the file: a case or a seed list reads `process.env.SCALIUS_TEST_TIER === "release"`
 *     (the migration tests replay every later migration in each populated case, the oracle
 *     tests run their extra seeds, the settings migration also runs Turso). The DVC random
 *     walk runs in neither tier: only its own switch (`DVC_SEEDS`) runs it, which the rulebook
 *     proof sets (rules/rulebook.mjs CITATION_ENV).
 *
 * A rule-cited test must still be collected by a lane CI runs: the per-change tier keeps every
 * cited file, so only an uncited file belongs in `DEEP_TESTS`.
 */
import { readFileSync } from "node:fs";
import { enableCompileCache } from "node:module";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";

import { configDefaults, defineConfig } from "vitest/config";

import { SERIAL_TESTS, testPass } from "./scripts/test-passes.mjs";

function fromRoot(path: string): string {
  return fileURLToPath(new URL(path, import.meta.url));
}

const releaseTier = process.env.SCALIUS_TEST_TIER === "release";
if (process.env.SCALIUS_TEST_TIER && !["change", "release"].includes(process.env.SCALIUS_TEST_TIER)) {
  throw new Error(`SCALIUS_TEST_TIER must be "change" or "release", got "${process.env.SCALIUS_TEST_TIER}"`);
}
// Ops tooling tests: each builds a full migrated database (and a Turso export or upload bundle)
// and runs for most of a minute on its own. No rule cites them.
const DEEP_TESTS = [...SERIAL_TESTS];
const adminSrc = fromRoot("./apps/admin-v2/src/");
const storefrontSrc = fromRoot("./apps/storefront/src/");
// Node's on-disk compile cache for this process and the forked test workers.
process.env.NODE_COMPILE_CACHE ??= fromRoot("./node_modules/.cache/node-compile");
enableCompileCache(process.env.NODE_COMPILE_CACHE);

// Side-effect-free packages: their test files share one module graph per worker.
const PURE_TESTS = [
  "packages/shared/**/*.test.?(c|m)[jt]s?(x)",
  "packages/plugin-sdk/**/*.test.?(c|m)[jt]s?(x)",
];
// `pnpm test` runs two passes (`scripts/test-passes.mjs`): the parallel pass
// leaves the serial files out, the serial pass collects only them.
const pass = testPass();
// Test processes: half the cores, two to six (a 16 GB host shares them with
// typechecks and other agents; each app fork holds migrated D1 images and a
// DOM). `SCALIUS_TEST_WORKERS` overrides it; `--maxWorkers` wins over both.
const testWorkers = Number(process.env.SCALIUS_TEST_WORKERS) || Math.min(6, Math.max(2, Math.floor(availableParallelism() / 2)));
const cloudflareWorkersModuleId = "cloudflare:workers";
const resolvedCloudflareWorkersModuleId = "\0cloudflare-workers-vitest";

export default defineConfig({
  plugins: [
    {
      // Admin and storefront both map "@/" to their own src; resolve it by importer.
      name: "scalius-app-src-alias",
      enforce: "pre",
      resolveId(id, importer) {
        if (!id.startsWith("@/")) return undefined;
        const appSrc = importer?.includes("/apps/admin-v2/") ? adminSrc : storefrontSrc;
        return this.resolve(appSrc + id.slice(2), importer, { skipSelf: true });
      },
    },
    {
      // A `*.txt` import is its text, as Wrangler bundles it (a Text module);
      // Vite would hand over an asset URL.
      name: "scalius-text-modules",
      enforce: "pre",
      load(id) {
        if (!id.endsWith(".txt")) return undefined;
        return `export default ${JSON.stringify(readFileSync(id, "utf8"))};`;
      },
    },
    {
      name: "cloudflare-workers-vitest",
      resolveId(id) {
        if (id === cloudflareWorkersModuleId) {
          return resolvedCloudflareWorkersModuleId;
        }
        return undefined;
      },
      load(id) {
        if (id === resolvedCloudflareWorkersModuleId) {
          return "export const env = {}; export class WorkerEntrypoint {}; export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }";
        }
        return undefined;
      },
    },
  ],
  resolve: {
    alias: {
      "~/": adminSrc,
    },
  },
  test: {
    globals: true,
    // Lets the bundled loader's egress guard follow tests' fetch stubs.
    setupFiles: [fromRoot("./scripts/vitest-setup.mjs")],
    // A console line a test file writes while its worker is closing is a race inside the runner
    // ("Closing rpc while onUserConsoleLog was pending"), not a failure of the code under test: on a
    // cold cache it failed a run in which every test passed. Every other unhandled error still fails the run.
    onUnhandledError(error) {
      if (error?.name === "EnvironmentTeardownError" && /"onUserConsoleLog" was pending/.test(String(error.message))) return false;
    },
    maxWorkers: testWorkers,
    // One limit sized for a loaded host, instead of per-file overrides. A
    // test that is long by design (a property or race gate, a scale run)
    // keeps its own, larger limit.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // The OAuth provider imports `cloudflare:workers`; inline it so the stub above resolves.
    server: { deps: { inline: ["@cloudflare/workers-oauth-provider"] } },
    // Frozen review copies and agent checkouts are not source test suites.
    exclude: [...configDefaults.exclude, ".claude/**", "audit/**"],
    // Transformed modules persist in node_modules/.vitest-cache between runs.
    fsModuleCache: true,
    // Each run records the modules every test file loaded, so `--changed`
    // (`pnpm test:affected`, scripts/test-affected.mjs) selects by what a test
    // really imports instead of walking the static graph.
    experimental: { recordDependencies: true },
    // Vitest's default also lists `**/package.json`, which makes `--changed` select every
    // file when any manifest changes. scripts/test-affected.mjs selects by package for
    // workspace manifests and the lockfile, and runs everything for the root manifest.
    forceRerunTriggers: ["**/{vitest,vite}.config.*"],
    projects: [
      ...(pass === "serial"
        ? []
        : [
            {
              extends: true,
              test: {
                name: "pure",
                include: PURE_TESTS,
                // No per-file module reset: these modules hold no state. Globals and
                // env stubs are still undone after every test.
                isolate: false,
                unstubGlobals: true,
                unstubEnvs: true,
              },
            },
          ]),
      {
        extends: true,
        test: {
          name: "app",
          ...(pass === "serial" ? { include: SERIAL_TESTS } : {}),
          exclude: [
            ...configDefaults.exclude,
            ".claude/**",
            "audit/**",
            ...PURE_TESTS,
            ...(pass === "parallel" ? SERIAL_TESTS : []),
            ...(releaseTier ? [] : DEEP_TESTS),
          ],
          // Every migrated D1/Turso image the suite asks for, built once for
          // all test processes; the storefront's generated build id.
          globalSetup: [
            "./packages/database/src/testing/migrated-image-setup.ts",
            "./apps/storefront/scripts/test-build-id-setup.mjs",
          ],
        },
      },
    ],
  },
});
