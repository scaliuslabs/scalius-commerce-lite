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
 * With `--reuse <earlier dir>` a pass runs only the files whose earlier result no
 * longer stands, and its report holds the others' (scripts/test-reuse.mjs).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolvePnpmExecutable } from "./dev-local-utils.mjs";
import { SERIAL_TESTS, TEST_PASS_ENV } from "./test-passes.mjs";
import { carryStatementCensus } from "../packages/database/src/testing/statement-census.ts";
import { checkoutTestFiles } from "./test-affected.mjs";
import { insideRepo, reportEnv, treeDigest } from "./test-report.mjs";
import { completeReport, passFiles, reusableResults } from "./test-reuse.mjs";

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

/** `<name> <dir>` (or `<name>=<dir>`) taken out of the arguments: `{ dir, args }`. */
export function takeFolder(name, argv) {
  const args = [];
  let dir = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === name) {
      dir = argv[(index += 1)];
      if (!dir) throw new Error(`${name} needs a folder`);
    } else if (arg.startsWith(`${name}=`)) dir = arg.slice(name.length + 1);
    else args.push(arg);
  }
  return { dir: dir ? resolve(dir) : null, args };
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

/** The arguments a pass gives Vitest. The serial pass runs its files one at a time, whatever worker count the run asked for. */
export function passArgs(pass, args) {
  if (pass !== "serial") return args;
  return ["--maxWorkers=1", ...args.filter((arg, index) => !/^--max-?workers(?:=|$)/iu.test(arg) && !/^--max-?workers$/iu.test(args[index - 1] ?? ""))];
}

/** Runs one pass and writes its report; the exit status. */
function runPass(pnpm, { pass, env: added }, passed, report) {
  const env = { ...process.env, ...added, [TEST_PASS_ENV]: pass };
  let files = [];
  let reused = null;
  if (report?.reuse) {
    const earlier = env.SCALIUS_STATEMENT_CENSUS && !report.census
      ? { reason: `${report.reuse} has no statement census beside it` }
      : reusableResults(report.reuse, pass, { root, env: reportEnv(env) });
    if (earlier.results) {
      reused = earlier;
      files = passFiles(pass, checkoutTestFiles()).filter((file) => !earlier.results.has(file));
    }
    console.log(reused
      ? `${pass}: ${reused.results.size} test file(s) stand from ${report.reuse}, ${files.length} to run.`
      : `${pass}: every test file runs: ${earlier.reason}.`);
  }
  let exit = 0;
  let signal = null;
  // Errors outside the tests, one line each (vitest.config.ts): a later run must not reuse this one's results then.
  const unhandled = report ? join(report.dir, `${pass}.unhandled`) : undefined;
  if (!reused || files.length > 0) {
    const result = spawnSync(pnpm, ["exec", "vitest", "run", "--passWithNoTests", ...files, ...passArgs(pass, passed), ...reportArgs(report?.dir, pass, passed)], {
      stdio: "inherit",
      env: { ...env, ...(unhandled ? { SCALIUS_TEST_UNHANDLED: unhandled } : {}) },
    });
    exit = result.status ?? 1;
    signal = result.signal;
  }
  if (report) {
    const counts = completeReport(report.dir, pass, { root, reused });
    if (reused && env.SCALIUS_STATEMENT_CENSUS) carryStatementCensus(report.census, env.SCALIUS_STATEMENT_CENSUS, new Set(reused.results.keys()));
    const errors = existsSync(unhandled) ? readFileSync(unhandled, "utf8").split("\n").filter(Boolean).length : 0;
    const meta = { pass, exit, signal, ...report.meta, env: reportEnv(env), args: passed, ...counts, unhandled: signal ? null : errors };
    writeFileSync(join(report.dir, `${pass}.meta.json`), `${JSON.stringify(meta, null, 2)}\n`);
  }
  return exit;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const pnpm = resolvePnpmExecutable();
  const { dir: reportDir, args: rest } = takeFolder("--report-dir", process.argv.slice(2));
  const { dir: reuse, args: passed } = takeFolder("--reuse", rest);
  if (reuse && !reportDir) throw new Error("--reuse needs --report-dir: the reused results go into the new report");
  if (reuse && fileFilters(passed).length > 0) throw new Error("--reuse chooses the files itself: name none");
  let report = null;
  if (reportDir) {
    // A stale pass from an earlier run must not stand in for one this run skipped or lost.
    mkdirSync(reportDir, { recursive: true });
    for (const pass of ["parallel", "serial"]) {
      for (const suffix of ["json", "meta.json", "records.json", "unhandled"]) rmSync(join(reportDir, `${pass}.${suffix}`), { force: true });
    }
    const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim();
    const census = reuse ? join(dirname(reuse), "statement-census") : null;
    report = { dir: reportDir, reuse, census: census && existsSync(census) ? census : null, meta: { head, tree: treeDigest(root, { exclude: insideRepo(root, reportDir) }) } };
  }
  const exits = runPlan(passed).map((pass) => runPass(pnpm, pass, passed, report));
  process.exit(exits.find((exit) => exit !== 0) ?? 0);
}
