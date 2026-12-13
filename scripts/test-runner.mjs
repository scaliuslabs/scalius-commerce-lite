#!/usr/bin/env node
/**
 * `pnpm test`: the whole suite in two passes (`scripts/test-passes.mjs`).
 * The parallel pass leaves the serial files out; the serial pass then runs
 * only them, on one worker. Every argument, file filter or flag, goes to the
 * passes: `pnpm test --reporter=dot` keeps the serial pass, and
 * `pnpm test <path>...` starts only the pass(es) that own those paths, so a
 * targeted run boots Vitest (config, global setup) once, not twice.
 *
 * The serial files are the deep tier (vitest.config.ts): the serial pass runs
 * at `SCALIUS_TEST_TIER=release`, or when a filter names one of its files (then
 * at the release tier, which collects it); otherwise it would collect nothing,
 * and is not started.
 *
 * `--report-dir <dir>` keeps the results for the rulebook proof
 * (scripts/test-report.mjs): each pass also writes Vitest's JSON report to
 * `<dir>/<pass>.json` and its exit status, tree and env to `<dir>/<pass>.meta.json`.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolvePnpmExecutable } from "./dev-local-utils.mjs";
import { SERIAL_TESTS, TEST_PASS_ENV } from "./test-passes.mjs";
import { insideRepo, reportEnv, treeDigest } from "./test-report.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** File filters among the arguments: paths, not flags or flag values. */
function fileFilters(args) {
  return args.filter((arg, index) => !arg.startsWith("-")
    && (arg.includes("/") || /\.test\.(?:c|m)?[jt]sx?$/.test(arg))
    && !(index > 0 && /^-(t|-testNamePattern|-reporter|-project|-outputFile[^=]*)$/.test(args[index - 1])));
}

/** Which passes a run needs: both without file filters, else the passes owning a filtered file. */
export function passesFor(args) {
  const filters = fileFilters(args);
  if (filters.length === 0) return { parallel: true, serial: true };
  const serialOnly = (filter) => SERIAL_TESTS.some((file) => file.endsWith(filter) || filter.endsWith(file));
  return {
    parallel: filters.some((filter) => !serialOnly(filter)),
    serial: filters.some((filter) => SERIAL_TESTS.some((file) => file.includes(filter) || filter.endsWith(file))),
  };
}

/** `--report-dir <dir>` (or `=<dir>`) taken out of the arguments: `{ reportDir, args }`. */
export function takeReportDir(argv) {
  const args = [];
  let reportDir = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--report-dir") {
      reportDir = argv[(index += 1)];
      if (!reportDir) throw new Error("--report-dir needs a folder");
    } else if (arg.startsWith("--report-dir=")) reportDir = arg.slice("--report-dir=".length);
    else args.push(arg);
  }
  return { reportDir: reportDir ? resolve(reportDir) : null, args };
}

/** The Vitest arguments that add a pass's JSON report beside the reporter the run asked for. */
export function reportArgs(reportDir, pass, args) {
  if (!reportDir) return [];
  const chosen = args.some((arg) => arg === "--reporter" || arg.startsWith("--reporter="));
  return [...(chosen ? [] : ["--reporter=default"]), "--reporter=json", `--outputFile.json=${join(reportDir, `${pass}.json`)}`];
}

/**
 * The passes a run starts, each with the env it adds: `[{ pass, env }]`. The
 * serial pass runs only in the release tier, or at it when a filter names a
 * serial file.
 */
export function runPlan(args, env = process.env) {
  const passes = passesFor(args);
  const plan = passes.parallel ? [{ pass: "parallel", env: {} }] : [];
  const named = fileFilters(args).some((filter) => SERIAL_TESTS.some((file) => file.endsWith(filter) || filter.endsWith(file)));
  if (passes.serial && (env.SCALIUS_TEST_TIER === "release" || named)) plan.push({ pass: "serial", env: { SCALIUS_TEST_TIER: "release" } });
  return plan;
}

function vitest(pnpm, { pass, env: added }, passed, report) {
  const env = { ...process.env, ...added, [TEST_PASS_ENV]: pass };
  const args = pass === "serial" ? ["--maxWorkers=1"] : [];
  const result = spawnSync(pnpm, ["exec", "vitest", "run", "--passWithNoTests", ...args, ...passed, ...reportArgs(report?.dir, pass, passed)], {
    stdio: "inherit",
    env,
  });
  const exit = result.status ?? 1;
  if (report) {
    const meta = { pass, exit, signal: result.signal, ...report.meta, env: reportEnv(env), args: passed };
    writeFileSync(join(report.dir, `${pass}.meta.json`), `${JSON.stringify(meta, null, 2)}\n`);
  }
  return exit;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const pnpm = resolvePnpmExecutable();
  const { reportDir, args: passed } = takeReportDir(process.argv.slice(2));
  let report = null;
  if (reportDir) {
    // A stale pass from an earlier run must not stand in for one this run skipped or lost.
    mkdirSync(reportDir, { recursive: true });
    for (const pass of ["parallel", "serial"]) {
      for (const file of [`${pass}.json`, `${pass}.meta.json`]) rmSync(join(reportDir, file), { force: true });
    }
    const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim();
    report = { dir: reportDir, meta: { head, tree: treeDigest(root, { exclude: insideRepo(root, reportDir) }) } };
  }
  const exits = runPlan(passed).map((pass) => vitest(pnpm, pass, passed, report));
  process.exit(exits.find((exit) => exit !== 0) ?? 0);
}
