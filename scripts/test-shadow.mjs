#!/usr/bin/env node
/**
 * `pnpm test:shadow --provider postgres|turso [--files <test files…>] [--update]`
 *
 * Runs the test files that build a node:sqlite test database with every statement shadowed on a second
 * engine (packages/database/src/testing/shadow.ts) and holds the result to a shrinking list of files not
 * yet clean on that engine (scripts/shadow-parity-pending.json):
 *
 *  - a file that fails and is not listed fails the run: a new difference between SQLite and the engine;
 *  - a listed file that now passes fails the run too, until `--update` takes it off the list. `--update`
 *    only removes files (a provider with no list yet records its first one).
 *
 * The PostgreSQL shadow needs SCALIUS_TEST_POSTGRES_URL (a disposable server). Each mismatch and note
 * lands in the report (SCALIUS_TEST_SHADOW_REPORT, default under the system temp directory), summarised
 * at the end by cause.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PENDING = join(ROOT, "scripts/shadow-parity-pending.json");
const HARNESS = /\b(?:createSqliteD1Database|createMigratedSqlite|createSqliteTursoDatabase)\b/;
const SKIPPED = new Set(["node_modules", "dist", ".git", ".claude", "audit", ".turbo", ".wrangler", ".astro"]);
const CHUNK = 60;

function parseArguments(argv) {
  const options = { provider: undefined, files: [], update: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--provider") options.provider = argv[++index];
    else if (argument === "--update") options.update = true;
    else if (argument === "--files") {
      while (argv[index + 1] && !argv[index + 1].startsWith("--")) options.files.push(argv[++index]);
    } else throw new Error(`unknown argument ${argument}`);
  }
  if (options.provider !== "postgres" && options.provider !== "turso") throw new Error("--provider must be postgres or turso");
  return options;
}

function testFiles(directory = ROOT) {
  const found = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (SKIPPED.has(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...testFiles(path));
    else if (/\.test\.ts$/.test(entry.name) && HARNESS.test(readFileSync(path, "utf8"))) found.push(relative(ROOT, path));
  }
  return found.sort();
}

function readPending() {
  return existsSync(PENDING) ? JSON.parse(readFileSync(PENDING, "utf8")) : {};
}

function summarise(reportPath) {
  if (!existsSync(reportPath)) return;
  const causes = new Map();
  for (const line of readFileSync(reportPath, "utf8").split("\n")) {
    if (!line) continue;
    const entry = JSON.parse(line);
    if (entry.type === "replayed") continue;
    const key = entry.type === "mismatch"
      ? `mismatch: ${entry.reason}${entry.shadow?.message ? ` (${entry.shadow.message.slice(0, 100)})` : ""}`
      : `${entry.kind}: ${entry.reason.slice(0, 140)}`;
    const files = causes.get(key) ?? new Set();
    files.add(entry.origin ?? entry.file);
    causes.set(key, files);
  }
  const rows = [...causes].sort((a, b) => b[1].size - a[1].size);
  console.log(`\nShadow report (${reportPath}), by cause:`);
  for (const [cause, files] of rows.slice(0, 40)) console.log(`  ${String(files.size).padStart(4)} files  ${cause}`);
}

const options = parseArguments(process.argv.slice(2));
if (options.provider === "postgres" && !process.env.SCALIUS_TEST_POSTGRES_URL) {
  throw new Error("The PostgreSQL shadow needs SCALIUS_TEST_POSTGRES_URL (a disposable server).");
}
const files = options.files.length > 0 ? options.files : testFiles();
const scratch = mkdtempSync(join(tmpdir(), "scalius-shadow-"));
const report = process.env.SCALIUS_TEST_SHADOW_REPORT ?? join(scratch, "report.jsonl");
const failed = new Set();
const ran = new Set();
for (let start = 0; start < files.length; start += CHUNK) {
  const chunk = files.slice(start, start + CHUNK);
  const output = join(scratch, `results-${start}.json`);
  spawnSync("pnpm", ["exec", "vitest", "run", ...chunk, "--reporter=dot", "--reporter=json", `--outputFile.json=${output}`], {
    cwd: ROOT,
    stdio: "inherit",
    env: { ...process.env, SCALIUS_TEST_SHADOW: options.provider, SCALIUS_TEST_SHADOW_REPORT: report },
  });
  if (!existsSync(output)) {
    for (const file of chunk) failed.add(file);
    continue;
  }
  for (const result of JSON.parse(readFileSync(output, "utf8")).testResults) {
    const file = relative(ROOT, result.name);
    ran.add(file);
    if (result.status !== "passed") failed.add(file);
  }
}

const pendingAll = readPending();
const listed = pendingAll[options.provider];
const pending = new Set(listed ?? []);
const newlyFailing = [...failed].filter((file) => !pending.has(file)).sort();
const nowPassing = [...pending].filter((file) => ran.has(file) && !failed.has(file)).sort();
summarise(report);
console.log(`\n${options.provider}: ${ran.size} files run, ${failed.size} failing, ${pending.size} listed as not yet clean.`);

if (options.update) {
  pendingAll[options.provider] = listed === undefined
    ? [...failed].sort()
    : [...pending].filter((file) => !nowPassing.includes(file)).sort();
  writeFileSync(PENDING, `${JSON.stringify(pendingAll, null, 2)}\n`);
  console.log(`Updated ${relative(ROOT, PENDING)}: ${pendingAll[options.provider].length} files listed for ${options.provider}.`);
}
let exitCode = 0;
if (newlyFailing.length > 0) {
  console.error(`\nNew ${options.provider} parity failures (not on the list; fix them):\n  ${newlyFailing.join("\n  ")}`);
  exitCode = 1;
}
if (nowPassing.length > 0 && !options.update) {
  console.error(`\nListed files that now pass on ${options.provider} (run with --update to take them off the list):\n  ${nowPassing.join("\n  ")}`);
  exitCode = 1;
}
process.exit(exitCode);
