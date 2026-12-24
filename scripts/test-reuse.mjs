/**
 * A suite run that repeats only what its last run no longer proves: `pnpm test --report-dir <dir>
 * --reuse <earlier dir>` (scripts/test-runner.mjs, `pnpm ci:local`).
 *
 * Beside a pass's JSON report, `<pass>.records.json` keeps what each of its test files read
 * (scripts/test-read-recorder.mjs). A file's earlier result stands when it passed, in the same env
 * (scripts/test-report.mjs `reportEnv`), at most MAX_AGE_DAYS ago, and nothing it read has changed
 * since, by the rules of `pnpm test:affected`. The new report holds both kinds, with their records, so
 * runs chain: each needs only the report before it. An earlier run that an error outside the tests failed
 * is not reused: Vitest cannot say which file caused it.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

import { checkoutSelection, checkoutRecords, dumpRecords, loadRecords } from "./test-affected.mjs";
import { SERIAL_TESTS } from "./test-passes.mjs";

/** A result older than this runs again: a test may read the calendar, which no record holds. */
export const MAX_AGE_DAYS = 7;

const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const fileOf = (root, result) => relative(root, result.name).split("\\").join("/");
const passed = (result) => result.status === "passed" && result.assertionResults.every((assertion) => assertion.status !== "failed");

/**
 * The results of `dir`'s `pass` that still stand: `{ results, records }`, or `{ reason }` when none may.
 * `env` is this pass's `reportEnv`; `select(records, files)` answers as `selectTests` does.
 */
export function reusableResults(dir, pass, { root, env, now = Date.now(), select = checkoutSelection }) {
  const paths = { meta: join(dir, `${pass}.meta.json`), report: join(dir, `${pass}.json`), records: join(dir, `${pass}.records.json`) };
  if (!Object.values(paths).every((path) => existsSync(path))) return { reason: `${dir} holds no whole ${pass} pass` };
  const meta = read(paths.meta);
  if (JSON.stringify(meta.env) !== JSON.stringify(env)) return { reason: "the earlier run had another env" };
  if (meta.unhandled !== 0) return { reason: "an error outside the tests failed the earlier run" };
  const oldest = now - MAX_AGE_DAYS * 86_400_000;
  const candidates = new Map(read(paths.report).testResults
    .filter((result) => passed(result) && result.startTime >= oldest)
    .map((result) => [fileOf(root, result), result]));
  const records = loadRecords([paths.records]);
  const selection = select(records, [...candidates.keys()]);
  if (selection.all) return { reason: selection.reason };
  for (const file of selection.files.keys()) candidates.delete(file);
  return { results: candidates, records };
}

/** The test files `pass` collects, from every test file of the checkout. */
export function passFiles(pass, testFiles) {
  return testFiles.filter((file) => SERIAL_TESTS.includes(file) === (pass === "serial"));
}

/** Adds the results that stand to `pass`'s report in `dir`, and keeps the records of every file it now holds. */
export function completeReport(dir, pass, { root, reused = null }) {
  const path = join(dir, `${pass}.json`);
  const report = existsSync(path) ? read(path) : { testResults: [] };
  const ran = new Set(report.testResults.map((result) => fileOf(root, result)));
  const kept = [...(reused?.results ?? [])].filter(([file]) => !ran.has(file));
  if (kept.length > 0) {
    report.testResults.push(...kept.map(([, result]) => result));
    writeFileSync(path, JSON.stringify(report));
  }
  const records = checkoutRecords(root);
  const sources = [[records, ran], ...(kept.length > 0 ? [[reused.records, new Set(kept.map(([file]) => file))]] : [])];
  writeFileSync(join(dir, `${pass}.records.json`), JSON.stringify(dumpRecords(sources)));
  return { ran: ran.size, reused: kept.length };
}
