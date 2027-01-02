#!/usr/bin/env node
/**
 * `pnpm ci:local`: every job of `.github/workflows/ci.yml` on this machine.
 * This is the merge and release gate; GitHub Actions runs only the clean-machine
 * gates per push and the full suite weekly (the private repo's minutes are limited).
 *
 *   pnpm ci:local                 the pre-merge lane: gates, suite, every rule's proof judged from
 *                                 the suite's report, builds; the rendered private pages and the
 *                                 canary builds only when the change reaches them
 *   pnpm ci:local --release       everything, the suite at SCALIUS_TEST_TIER=release: what a
 *                                 release or a deploy needs
 *   pnpm ci:local --quick         the gates only (no suite, no rulebook proof, no builds)
 *   pnpm ci:local --only lint,typecheck
 *   pnpm ci:local --skip rulebook
 *   pnpm ci:local --from suite    resume at a step
 *   pnpm ci:local --fresh         run every test file (the release lane does; the pre-merge lane keeps the
 *                                 results of its last suite run that still stand, scripts/test-reuse.mjs)
 *   pnpm ci:local --release --reuse  the release lane, resumed after a fix: it keeps those results too
 *   pnpm ci:local --base <ref>    the change base (default origin/mono-repo)
 *   pnpm ci:local --stop          stop at the first failing step (default: run them all)
 *   pnpm ci:local --list
 *
 * The cheap gates run as three concurrent groups after install and regen. Each step's
 * output goes to `node_modules/.cache/ci-local/<run>/<step>.log` (the last KEPT_RUNS runs are kept); the summary prints every
 * step's real exit code (and `summary.json` keeps it with each step's time and every lane
 * skip's reason), and the run exits 1 if any failed. PostgreSQL 15 for the suites that need
 * it is a throwaway local cluster, started here and removed afterwards, unless
 * `SCALIUS_TEST_POSTGRES_URL` already names one. One run at a time: this is the heavy gate
 * runner (16 GB host).
 */
import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONTRACT_TESTS } from "../packages/shared/src/contract/seals.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Groups of the cheap gates that run at once, each group's steps in order: the TypeScript pair,
 * the repository and rulebook checks, the contract seals. Measured on a loaded host each group
 * took 1.5 to 2.2 minutes; three heavy processes at once, as before.
 */
const GATE_GROUPS = 3;
/** Test processes for the suite (vitest.config.ts): this lane owns the machine. */
const SUITE_WORKERS = process.env.SCALIUS_TEST_WORKERS || "6"; // more on a machine with the memory for it (about 1 GB each)

/** The rendered private pages gate (`pnpm test:private-pages`); the rules that cite it in `code` are what it proves. */
export const PRIVATE_PAGES_GATE = "apps/storefront/test-support/private-pages.properties.browser.mjs";

/**
 * What decides how a build inlines env, which the canary builds prove it cannot: bundler and
 * Worker configs, env declarations, the dependency set, and the two guards themselves.
 */
export const BUILD_PLUMBING = [
  /(^|\/)(vite|astro)\.config\.[cm]?[jt]s$/u,
  /(^|\/)wrangler(\.[\w-]+)?\.(toml|jsonc?)$/u,
  /(^|\/)(env|worker-configuration)\.d\.ts$/u,
  /^scripts\/check-(dist-secrets|build-canaries)\.mjs$/u,
  /^(pnpm-lock\.yaml|pnpm-workspace\.yaml|package\.json)$/u,
  /^apps\/[^/]+\/package\.json$/u,
];

/**
 * The workflow's steps in order. `broad`: left out of `--quick`. `postgres`: needs the server.
 * `group`: one of the cheap gates' concurrent groups. `release`: the release lane only.
 * `onlyIf`: the pre-merge lane runs it only when `test(context)` holds (`laneContext`).
 */
export function ciSteps({ base, scripts, reportDir = "<run>/suite-report", bundlesDir = "<run>/bundles", censusDir = "<run>/statement-census", release = false, reuse = null }) {
  const steps = [
    { id: "install", name: "Install dependencies", cmd: "pnpm install --frozen-lockfile" },
    // Before the gates: they read what it regenerates.
    { id: "regen", name: "Generated file freshness", cmd: "pnpm regen:check" },
    { id: "typecheck", name: "Typecheck", cmd: "pnpm typecheck", group: "types" },
    { id: "lint", name: "Lint", cmd: "pnpm lint", group: "types" },
    { id: "hygiene", name: "Repository hygiene", cmd: "node scripts/repository-hygiene.mjs", group: "checks" },
    // The whole change from its base, committed or not: a fix in a later commit cannot hide behind HEAD alone.
    { id: "whitespace", name: "Whitespace guard", cmd: `git diff --check --no-renames "$(git merge-base ${base} HEAD)"`, group: "checks" },
    { id: "audit", name: "Dependency audit", cmd: "pnpm audit --audit-level moderate", group: "checks" },
    { id: "env", name: "Worker env binding guard", cmd: "pnpm check:env", group: "checks" },
    { id: "public-words", name: "Public copy says nothing private", cmd: "node internal/export/words-check.mjs", group: "checks" },
    // Unused files, exports and dependencies (knip.jsonc), in about ten seconds.
    { id: "dead-code", name: "Dead code", cmd: "pnpm check:dead-code", group: "checks" },
    { id: "migrations", name: "Migration metadata guard", cmd: "pnpm --filter @scalius/database check:migrations", group: "checks" },
    { id: "rules", name: "Rulebook check", cmd: "node rules/cli.mjs check", group: "checks" },
    { id: "impact", name: "Rule impact", cmd: `node rules/cli.mjs impact --base ${base}`, group: "checks" },
    // Not a CI job: GitHub's own scheduled runs, which nobody watches.
    { id: "scheduled", name: "Scheduled workflows are green", cmd: "node scripts/scheduled-checks.mjs", group: "checks", broad: true, release: true },
    // The theme and app contract: every seal test, then the judge against the last release tag. In --quick.
    // Each seal test records what it generated (SCALIUS_CONTRACT_RUN); the judge requires one record per seal.
    { id: "contract", name: "Contract seals and judge", cmd: `SCALIUS_CONTRACT_RUN=ci-$$ pnpm exec vitest run ${CONTRACT_TESTS.join(" ")} --maxWorkers=2 && node scripts/contract-lock.mjs judge --run ci-$$`, group: "contract" },
    // Before the suite: its tests of the built apps (the storefront's chunk graph) read the build on disk, and a build
    // left by an earlier tree would be judged in this one's name.
    { id: "build", name: "Build", cmd: "pnpm build", broad: true },
    {
      id: "suite",
      name: "Full test suite",
      cmd: `pnpm test --report-dir ${reportDir}${reuse ? ` --reuse ${reuse}` : ""}`,
      // Records every statement the suite's test databases run, for the statement census below.
      env: { SCALIUS_TEST_WORKERS: SUITE_WORKERS, SCALIUS_STATEMENT_CENSUS: censusDir, ...(release ? { SCALIUS_TEST_TIER: "release" } : {}) },
      broad: true,
      postgres: true,
    },
    // Every statement the suite ran prepares and plans on PostgreSQL and prepares on the Turso engine
    // (packages/database/src/testing/statement-census.ts).
    {
      id: "statement-census",
      name: "Statement census on PostgreSQL and Turso",
      cmd: "pnpm exec vitest run packages/database/__tests__/statement-census.postgres-native.test.ts packages/database/__tests__/statement-census.turso.test.ts --maxWorkers=2",
      // The release tier's recording is the whole census: an exception whose statement did not run is refused.
      env: { SCALIUS_STATEMENT_CENSUS_INPUT: censusDir, ...(release ? { SCALIUS_TEST_TIER: "release" } : {}) },
      broad: true,
      postgres: true,
    },
    // Every rule's proof, judged from the suite's own report; it runs here only what the report cannot stand for.
    {
      id: "rulebook",
      name: "Rulebook proof",
      cmd: `node rules/cli.mjs verify --strict --require postgres --max-workers ${Math.max(3, Math.floor(Number(SUITE_WORKERS) / 2))} --report ${reportDir}`,
      // Its own runs use the release tier whatever the lane (rules/rulebook.mjs PROOF_TIER); stated here for the release lane.
      ...(release ? { env: { SCALIUS_TEST_TIER: "release" } } : {}),
      broad: true,
      postgres: true,
    },
  ];
  // Real presses on the checkout's button while the server is still answering the last field (about a minute).
  if (scripts["test:first-press"]) steps.push({ id: "first-press", name: "The first press arrives", cmd: "pnpm test:first-press", broad: true });
  // "Read more" and the menu pressed on the built shop, and what they promise asked for (half a minute).
  if (scripts["test:opens"]) steps.push({ id: "opens", name: "What a control promises to open, it opens", cmd: "pnpm test:opens", broad: true });
  // The storefront audit's design rules on pages they must report and pages they must not (seconds, no gallery).
  if (scripts["quality:storefront"]) steps.push({ id: "design-rules", name: "The storefront audit's design rules", cmd: "pnpm quality:storefront --known-cases", broad: true });
  if (scripts["theme:pictures"]) steps.push({ id: "theme-pictures", name: "The theme page's pictures show today's looks", cmd: "pnpm theme:pictures --check", broad: true, release: true });
  if (scripts["test:floats"]) steps.push({ id: "floats", name: "What apps let float covers nothing", cmd: "pnpm test:floats", broad: true });
  if (scripts["test:papers"]) steps.push({ id: "papers", name: "Every paper, printed and read back", cmd: "pnpm test:papers", broad: true });
  if (scripts["test:private-pages"]) {
    steps.push({
      id: "private-pages",
      name: "Private pages, rendered",
      cmd: "pnpm test:private-pages",
      broad: true,
      onlyIf: {
        reason: `no change reaches a rule that cites ${PRIVATE_PAGES_GATE}`,
        test: (context) => context.privatePageRules.some((id) => context.rules.has(id)),
      },
    });
  }
  steps.push(
    // Also measures the dashboard's bundle budgets (scripts/admin-perf-check.mjs) on the API build it makes.
    // The bundle it makes is kept in the run's directory for the next step.
    { id: "dry-run", name: "API deploy dry-run", cmd: "pnpm run deploy:api -- --dry-run --skip-verified", env: { SCALIUS_DEPLOY_BUNDLES_DIR: bundlesDir }, broad: true },
    // Starts the dry run's API bundle and the built Storefront in workerd (a Worker that fails to boot passes every unit test).
    { id: "worker-boot", name: "Workers start in workerd", cmd: `pnpm check:worker-boot --bundles ${bundlesDir}`, broad: true },
    { id: "dist-secrets", name: "Dist secret guard", cmd: "pnpm check:dist-secrets", broad: true },
    {
      id: "canaries",
      name: "Build canary guard",
      cmd: "pnpm check:build-canaries",
      broad: true,
      onlyIf: {
        reason: "no bundler, Worker or env config, env read, dependency or guard changed",
        test: (context) => context.changed.some((file) => BUILD_PLUMBING.some((pattern) => pattern.test(file))) || context.envReads.length > 0,
      },
    },
    // Measures the build on disk, so it follows the build step.
    { id: "storefront-budgets", name: "Storefront size budgets", cmd: "pnpm check:storefront-budgets", broad: true },
    // Builds the SDK and the apps itself, in seconds: a gate a quick run keeps.
    { id: "sdk-budgets", name: "App SDK size budgets", cmd: "pnpm check:sdk-budgets" },
    // Not a CI job: the public repository is this one filtered (no tests, no rulebook), and a
    // gate that passes here can fail there (a policy that names a stripped file did, on beta 7).
    { id: "public-build", name: "Public copy builds", cmd: "node internal/export/export.mjs --check --build", broad: true, release: true },
    { id: "clean", name: "Working tree cleanliness", cmd: "git diff --exit-code" },
  );
  return steps;
}

/** Which steps a run takes, from its flags. Throws on a step id that does not exist. */
export function selectSteps(steps, { quick, only, skip, from }) {
  const ids = new Set(steps.map((step) => step.id));
  for (const id of [...(only ?? []), ...(skip ?? []), ...(from ? [from] : [])]) {
    if (!ids.has(id)) throw new Error(`No step "${id}". Steps: ${[...ids].join(", ")}`);
  }
  let chosen = steps;
  if (from) chosen = chosen.slice(chosen.findIndex((step) => step.id === from));
  if (only) return chosen.filter((step) => only.includes(step.id));
  if (quick) chosen = chosen.filter((step) => !step.broad);
  if (skip) chosen = chosen.filter((step) => !skip.includes(step.id));
  return chosen;
}

/**
 * The lane's cut of the chosen steps: `{ steps, skipped: [{ id, reason }] }`. The release lane
 * keeps everything. The pre-merge lane drops release-only steps and an `onlyIf` step whose
 * test fails on `context`; with no context (it could not be read) it keeps them. `--only`
 * (`explicit`) keeps what it names. A rulebook proof without the suite in the same run has
 * no report to read, so it runs every cited test itself.
 */
export function laneSteps(chosen, { release = false, explicit = false, context = null } = {}) {
  const skipped = [];
  const steps = release || explicit ? chosen : chosen.filter((step) => {
    if (step.release) skipped.push({ id: step.id, reason: "release lane only (--release)" });
    else if (step.onlyIf && context && !step.onlyIf.test(context)) skipped.push({ id: step.id, reason: step.onlyIf.reason });
    else return true;
    return false;
  });
  const suite = steps.some((step) => step.id === "suite");
  return {
    steps: steps.map((step) => (step.id === "rulebook" && !suite ? { ...step, cmd: step.cmd.replace(/ --report \S+$/u, "") } : step)),
    skipped,
  };
}

/** Consecutive `group` steps form one phase of concurrent groups; every other step is a phase alone. */
export function phases(steps) {
  const out = [];
  for (const step of steps) {
    const last = out.at(-1);
    if (step.group && last?.grouped) {
      const group = last.groups.find((entry) => entry[0].group === step.group);
      if (group) group.push(step);
      else last.groups.push([step]);
    } else out.push({ grouped: Boolean(step.group), groups: [[step]] });
  }
  return out.map((phase) => phase.groups);
}

export function parseArgs(argv) {
  const options = { base: "origin/mono-repo", quick: false, release: false, stop: false, list: false, fresh: false, reuse: false };
  const list = (value) => value.split(",").map((id) => id.trim()).filter(Boolean);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[(index += 1)];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === "--quick") options.quick = true;
    else if (arg === "--release") options.release = true;
    else if (arg === "--fresh") options.fresh = true;
    else if (arg === "--reuse") options.reuse = true;
    else if (arg === "--stop") options.stop = true;
    else if (arg === "--list") options.list = true;
    else if (arg === "--only") options.only = list(value());
    else if (arg === "--skip") options.skip = list(value());
    else if (arg === "--from") options.from = value();
    else if (arg === "--base") options.base = value();
    else throw new Error(`Unknown option ${arg}. See the header of scripts/ci-local.mjs.`);
  }
  if (options.quick && options.release) throw new Error("--quick and --release are two different runs: pick one");
  if (options.fresh && options.reuse) throw new Error("--fresh and --reuse are opposites: pick one");
  return options;
}

/**
 * What the pre-merge lane's `onlyIf` tests read, from the change since the merge base with
 * `base`, the working tree and untracked files included: `changed` files, `envReads` (app or
 * package source whose diff touches `import.meta.env` or `process.env`), `rules` (every
 * rule `rules impact` names: a changed code file, an edited rule, a changed cited test) and
 * `privatePageRules` (the rules whose `code` cites the private pages gate).
 * Null when any part cannot be read, so the lane runs everything instead of guessing.
 */
export function laneContext(base) {
  const git = (args) => {
    const run = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
    if (run.status !== 0) throw new Error(run.stderr);
    return run.stdout.split("\n").filter(Boolean);
  };
  try {
    const [mergeBase] = git(["merge-base", base, "HEAD"]);
    const changed = [...new Set([...git(["diff", "--name-only", "--no-renames", mergeBase]), ...git(["ls-files", "--others", "--exclude-standard"])])];
    const envReads = git(["diff", "--name-only", "--no-renames", "-G", "import\\.meta\\.env|process\\.env", mergeBase, "--", "apps", "packages", "plugins"])
      .filter((file) => !/\.(test|spec)\.[cm]?[jt]sx?$/u.test(file));
    const rules = (...args) => JSON.parse(spawnSync(process.execPath, ["rules/cli.mjs", ...args, "--json"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 }).stdout);
    const impact = rules("impact", "--base", base);
    const privatePageRules = rules("for", PRIVATE_PAGES_GATE).filter((rule) => !rule.nearby).map((rule) => rule.id);
    if (privatePageRules.length === 0) throw new Error(`no rule cites ${PRIVATE_PAGES_GATE}`);
    return { changed, envReads, rules: new Set([...impact.run, ...impact.impacted.map((rule) => rule.id)]), privatePageRules };
  } catch {
    return null;
  }
}

/** Run directories kept under node_modules/.cache/ci-local: the latest few, for reading a failure back. */
export const KEPT_RUNS = 10;

/** The newest run directory of `parent` whose suite ran whole at this lane's tier, or null: what `--reuse` reads. */
export function reusableRun(parent, { release }) {
  if (!existsSync(parent)) return null;
  const runs = readdirSync(parent).filter((name) => /^\d{4}-\d{2}-\d{2}T/u.test(name)).sort().reverse();
  for (const name of runs) {
    const meta = join(parent, name, "suite-report", "parallel.meta.json");
    if (!existsSync(meta)) continue;
    if ((JSON.parse(readFileSync(meta, "utf8")).env?.tier === "release") === release) return join(parent, name, "suite-report");
  }
  return null;
}

/**
 * Deletes all but the newest `keep` run directories of `parent` (their names are ISO
 * timestamps, so name order is time order) and returns the names deleted. Only
 * directories named like a run are touched.
 */
export function pruneRuns(parent, keep = KEPT_RUNS) {
  if (!existsSync(parent)) return [];
  const runs = readdirSync(parent, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}T/u.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  const stale = runs.slice(0, Math.max(0, runs.length - keep));
  for (const name of stale) rmSync(join(parent, name), { recursive: true, force: true });
  return stale;
}

function freePort() {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

function postgresBin() {
  const candidates = ["/opt/homebrew/opt/postgresql@15/bin", "/usr/local/opt/postgresql@15/bin", "/usr/lib/postgresql/15/bin"];
  const found = candidates.find((dir) => existsSync(join(dir, "initdb")));
  if (found) return found;
  const onPath = spawnSync("sh", ["-c", "command -v initdb"], { encoding: "utf8" }).stdout.trim();
  return onPath ? dirname(onPath) : null;
}

/** A throwaway PostgreSQL 15 cluster; `stop()` ends it and deletes its files. */
async function startPostgres(logDir) {
  const bin = postgresBin();
  if (!bin) throw new Error("PostgreSQL 15 not found (brew install postgresql@15), and SCALIUS_TEST_POSTGRES_URL is not set.");
  const data = mkdtempSync(join(tmpdir(), "scalius-ci-pg-"));
  const port = await freePort();
  // LC_ALL=C on both: without it the server refuses to start on macOS, and without -E UTF8 the suites fail.
  const env = { ...process.env, LC_ALL: "C" };
  const run = (file, args) => spawnSync(join(bin, file), args, { env, encoding: "utf8" });
  const init = run("initdb", ["-D", data, "-U", "postgres", "--auth=trust", "--locale=C", "-E", "UTF8"]);
  if (init.status !== 0) throw new Error(`initdb failed: ${init.stderr}`);
  // Test data only: no fsync, no synchronous commit, no full-page writes.
  const options = `-p ${port} -c listen_addresses=127.0.0.1 -c fsync=off -c synchronous_commit=off -c full_page_writes=off`;
  const start = run("pg_ctl", ["-D", data, "-l", join(logDir, "postgres.log"), "-w", "-o", options, "start"]);
  if (start.status !== 0) throw new Error(`PostgreSQL did not start: ${start.stderr || start.stdout}`);
  return {
    url: `postgres://postgres@127.0.0.1:${port}/postgres`,
    stop() {
      run("pg_ctl", ["-D", data, "-m", "immediate", "-w", "stop"]);
      rmSync(data, { recursive: true, force: true });
    },
  };
}

function runStep(step, env, logFile) {
  return new Promise((done) => {
    const log = createWriteStream(logFile);
    const child = spawn("sh", ["-c", step.cmd], { cwd: root, env: { ...env, ...step.env }, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    child.on("close", (code, signal) => log.end(() => done(code ?? (signal ? 128 : 1))));
  });
}

const minutes = (ms) => `${(ms / 60000).toFixed(1)} min`;

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts ?? {};
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const logDir = join(root, "node_modules", ".cache", "ci-local", stamp);
  const reuse = options.fresh || (options.release && !options.reuse) ? null : reusableRun(dirname(logDir), { release: options.release });
  const all = ciSteps({ reuse, base: options.base, scripts, reportDir: join(logDir, "suite-report"), bundlesDir: join(logDir, "bundles"), censusDir: join(logDir, "statement-census"), release: options.release });
  const chosen = selectSteps(all, options);
  const explicit = Boolean(options.only);
  const context = options.release || explicit || !chosen.some((step) => step.onlyIf) ? null : laneContext(options.base);
  const { steps, skipped } = laneSteps(chosen, { release: options.release, explicit, context });
  const lane = options.quick ? "quick" : options.release ? "release" : "pre-merge";
  if (options.list) {
    for (const step of steps) console.log(`${step.id.padEnd(20)} ${step.name}${step.group ? `  (gates: ${step.group})` : ""}${step.broad ? "  (broad)" : ""}`);
    for (const skip of skipped) console.log(`${skip.id.padEnd(20)} skipped: ${skip.reason}`);
    return 0;
  }

  mkdirSync(logDir, { recursive: true });
  pruneRuns(dirname(logDir));
  const head = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim();
  console.log(`ci:local (${lane}) on ${head}, ${steps.length} steps, logs in ${logDir}`);
  for (const skip of skipped) console.log(`  skip ${skip.id}: ${skip.reason}`);

  const env = { ...process.env, CI: "true" };
  let postgres = null;
  const cleanup = () => {
    if (postgres) postgres.stop();
    postgres = null;
  };
  process.on("SIGINT", () => {
    cleanup();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(143);
  });

  const results = [];
  const run = async (step) => {
    const started = Date.now();
    const exit = await runStep(step, env, join(logDir, `${step.id}.log`));
    const result = { id: step.id, name: step.name, exit, ms: Date.now() - started, ...(step.group ? { group: step.group } : {}) };
    results.push(result);
    return result;
  };
  const started = Date.now();
  try {
    for (const groups of phases(steps)) {
      if (groups.length === 1 && groups[0].length === 1) {
        const [[step]] = groups;
        if (step.postgres && !env.SCALIUS_TEST_POSTGRES_URL) {
          postgres = await startPostgres(logDir);
          env.SCALIUS_TEST_POSTGRES_URL = postgres.url;
        }
        process.stdout.write(`▶ ${step.name} ... `);
        const result = await run(step);
        console.log(`${result.exit === 0 ? "ok" : `FAILED (exit ${result.exit})`} in ${minutes(result.ms)}`);
        if (result.exit !== 0 && options.stop) break;
        continue;
      }
      // The cheap gates: their groups at once (at most GATE_GROUPS), each group's steps in order.
      console.log(`▶ ${groups.map((group) => group.map((step) => step.id).join(" then ")).join("  |  ")}`);
      const queue = [...groups];
      let failedHere = false;
      const worker = async () => {
        const stopped = () => failedHere && options.stop;
        for (let group = queue.shift(); group && !stopped(); group = queue.shift()) {
          for (const step of group) {
            if (stopped()) break;
            const result = await run(step);
            console.log(`  ${result.exit === 0 ? "ok" : `FAILED (exit ${result.exit})`} ${step.name} in ${minutes(result.ms)}`);
            if (result.exit !== 0) failedHere = true;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(GATE_GROUPS, groups.length) }, worker));
      if (failedHere && options.stop) break;
    }
  } finally {
    cleanup();
    // The dry run's Worker bundle (about 110 MB) is only for the boot step.
    rmSync(join(logDir, "bundles"), { recursive: true, force: true });
    // A statement census is about 200 MB, and only the newest is reused.
    if (existsSync(join(logDir, "statement-census"))) {
      for (const name of readdirSync(dirname(logDir))) if (name !== stamp) rmSync(join(dirname(logDir), name, "statement-census"), { recursive: true, force: true });
    }
  }

  const order = new Map(steps.map((step, index) => [step.id, index]));
  results.sort((a, b) => order.get(a.id) - order.get(b.id));
  const failed = results.filter((result) => result.exit !== 0);
  const notRun = steps.length - results.length;
  const wall = Date.now() - started;
  writeFileSync(join(logDir, "summary.json"), `${JSON.stringify({ head, base: options.base, lane, wallMs: wall, results, skipped, notRun }, null, 2)}\n`);
  console.log("");
  for (const result of results) {
    console.log(`${result.exit === 0 ? "✓" : "✗"} ${result.name.padEnd(28)} exit ${String(result.exit).padEnd(3)} ${minutes(result.ms)}`);
  }
  for (const skip of skipped) console.log(`- ${skip.id.padEnd(28)} skipped: ${skip.reason}`);
  if (notRun > 0) console.log(`${notRun} step(s) not run.`);
  console.log(`Wall time ${minutes(wall)}.`);
  if (failed.length > 0) {
    console.log(`\n${failed.length} failed. Read: ${failed.map((result) => join(logDir, `${result.id}.log`)).join("  ")}`);
    return 1;
  }
  console.log(notRun > 0 ? "\nStopped early." : `\nAll ${results.length} steps passed on ${head} (${lane} lane).`);
  return notRun > 0 ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(error.message);
      process.exit(2);
    },
  );
}
