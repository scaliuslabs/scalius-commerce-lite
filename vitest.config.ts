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
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { enableCompileCache } from "node:module";
import { availableParallelism } from "node:os";
import { join, relative } from "node:path";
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
// Workers inherit the main process's env: dates and collation read the same on every machine.
process.env.TZ ??= "UTC";
process.env.LANG ??= "en_US.UTF-8";
process.env.LC_ALL ??= "en_US.UTF-8";
// Node's on-disk compile cache for this process and the forked test workers.
process.env.NODE_COMPILE_CACHE ??= fromRoot("./node_modules/.cache/node-compile");
enableCompileCache(process.env.NODE_COMPILE_CACHE);

// Side-effect-free packages: their test files share one module graph per worker.
const TEST_GLOB = "*.test.?(c|m)[jt]s?(x)";
const PURE_DIRECTORIES = new Set(["packages/shared", "packages/plugin-sdk"]);
const PURE_TESTS = [...PURE_DIRECTORIES].map((directory) => `${directory}/**/${TEST_GLOB}`);
// An app test file that replaces or resets modules (`vi.mock`, `vi.doMock`, `vi.hoisted` code that
// runs before the imports, `vi.resetModules`) needs its own module graph: in a reused worker the
// replacement would leak into, or miss, the next file. Every other app test file shares one graph per
// worker (`isolate: false`): one function's test no longer re-imports ~700 modules. What a shared
// file leaves behind in globals, env, timers and spies is undone after it by
// scripts/vitest-shared-graph-setup.mjs; a file that still leaks state into the next one is named
// in ISOLATED_TESTS with the reason. Sharing is rolled out by directory: SHARED_DIRECTORIES lists the
// ones whose shared files passed in two file orders (`--sequence.shuffle.files`, seeds 1101 and 2202);
// add a directory after the same proof.
const SHARED_DIRECTORIES = ["apps/api/src/routes/", "apps/admin-v2/src/components/", "packages/database/", "packages/core/"];
// packages/core/src/modules from `delivery` on has not been through the proof yet: delete this line once it has.
const NOT_YET_SHARED = /^packages\/core\/src\/modules\/[d-z]/;
const MODULE_REPLACEMENT = /\bvi\.(?:mock|doMock|unmock|doUnmock|hoisted|resetModules)\(/;
const ISOLATED_TESTS = new Set<string>([
  // Each points SCALIUS_TEST_IMAGE_CACHE at a private directory before the image harness loads and
  // asserts what lands on disk; in a shared graph the harness has already fixed its directory and
  // holds the images in memory.
  "packages/database/__tests__/migrated-image-prebuild.test.ts",
  "packages/database/__tests__/provider-schema-replay.test.ts",
]);
const TEST_FILE = /\.test\.(?:c|m)?[jt]sx?$/;
const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", ".astro", ".turbo", ".wrangler", ".git", ".claude", "audit"]);
function appTests(): { shared: string[]; isolated: string[] } {
  const root = fromRoot("./");
  const shared: string[] = [];
  const isolated: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const file = relative(root, path);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name) && !PURE_DIRECTORIES.has(file)) walk(path);
      } else if (TEST_FILE.test(entry.name)) {
        const own = !SHARED_DIRECTORIES.some((directory) => file.startsWith(directory)) || NOT_YET_SHARED.test(file)
          || ISOLATED_TESTS.has(file) || SERIAL_TESTS.includes(file) || MODULE_REPLACEMENT.test(readFileSync(path, "utf8"));
        (own ? isolated : shared).push(file);
      }
    }
  };
  for (const name of ["apps", "internal", "packages", "plugins", "rules", "scripts", "tests"]) walk(join(root, name));
  return { shared: filePatterns(shared), isolated: filePatterns(isolated) };
}
// One brace pattern per package (`apps/api/{a.test.ts,src/b.test.ts}`): Vitest's glob takes seconds
// over thousands of literal patterns and well under one over a few dozen.
function filePatterns(files: string[]): string[] {
  const byPackage = new Map<string, string[]>();
  for (const file of files) {
    const parts = file.replace(/[[\]{}(),*?!+@$]/g, "\\$&").split("/");
    const depth = Math.min(2, parts.length - 1);
    const key = parts.slice(0, depth).join("/");
    byPackage.set(key, [...(byPackage.get(key) ?? []), parts.slice(depth).join("/")]);
  }
  return [...byPackage].map(([key, rest]) => `${key}/${rest.length === 1 ? rest[0] : `{${rest.join(",")}}`}`);
}
// `pnpm test` runs two passes (`scripts/test-passes.mjs`): the parallel pass
// leaves the serial files out, the serial pass collects only them.
const pass = testPass();
// Test processes: half the cores, two to six (a 16 GB host shares them with
// typechecks and other agents; each app fork holds migrated D1 images and a
// DOM). `SCALIUS_TEST_WORKERS` overrides it; `--maxWorkers` wins over both.
const TEST_LIMIT_MS = process.env.CI ? 120_000 : 30_000;
const testWorkers = Number(process.env.SCALIUS_TEST_WORKERS) || Math.min(6, Math.max(2, Math.floor(availableParallelism() / 2)));
const APP_TESTS = appTests();
// Every migrated D1/Turso image the suite asks for, built once for all test
// processes; the storefront's generated build id.
const APP_GLOBAL_SETUP = [
  "./packages/database/src/testing/migrated-image-setup.ts",
  "./apps/storefront/scripts/test-build-id-setup.mjs",
];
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
      // Counted for the run's report (scripts/test-runner.mjs).
      if (process.env.SCALIUS_TEST_UNHANDLED) appendFileSync(process.env.SCALIUS_TEST_UNHANDLED, `${error?.name}\n`);
    },
    maxWorkers: testWorkers,
    // One limit sized for a loaded host, instead of per-file overrides: it ends a
    // hang and measures nothing. A shared CI runner is several times slower than a
    // developer's machine, so it gets more. A test that is long by design (a
    // property or race gate, a scale run) keeps its own, larger limit.
    testTimeout: TEST_LIMIT_MS,
    hookTimeout: TEST_LIMIT_MS,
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
      ...(pass === "serial"
        ? []
        : [
            {
              extends: true,
              test: {
                name: "app-shared",
                include: APP_TESTS.shared,
                isolate: false,
                // Added to the root's setup files.
                setupFiles: [fromRoot("./scripts/vitest-shared-graph-setup.mjs")],
                globalSetup: APP_GLOBAL_SETUP,
              },
            },
          ]),
      {
        extends: true,
        test: {
          name: "app",
          include: pass === "serial" ? SERIAL_TESTS : APP_TESTS.isolated,
          exclude: [
            ...configDefaults.exclude,
            ".claude/**",
            "audit/**",
            ...(pass === "parallel" ? SERIAL_TESTS : []),
            ...(releaseTier ? [] : DEEP_TESTS),
          ],
          globalSetup: APP_GLOBAL_SETUP,
        },
      },
    ],
  },
});
