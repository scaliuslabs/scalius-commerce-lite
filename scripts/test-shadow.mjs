#!/usr/bin/env node
/**
 * `pnpm test:shadow --provider postgres|turso [--files <test files…>] [--update]`
 *
 * Runs every test file that builds a node:sqlite test database with each statement shadowed on a second
 * engine (packages/database/src/testing/shadow.ts), and holds the result to the list of files not yet
 * clean on that engine and why (scripts/shadow-parity-pending.json: file → the causes seen). It fails for
 *
 *  - a file that fails and is not listed;
 *  - a listed file that fails for a cause its line does not name: a new difference behind an old one;
 *  - a line whose file passes now, or no longer exists.
 *
 * `--update` takes lines that pass or are gone off the list and writes the causes of the rest; it never
 * adds a file. A test that can only run on SQLite says so itself, with the reason, on a line of its own:
 * `// No shadow: <reason>` (or `// No PostgreSQL shadow:`, `// No Turso shadow:`).
 *
 * The PostgreSQL shadow needs SCALIUS_TEST_POSTGRES_URL (a disposable server). Each mismatch and note
 * lands in the report (SCALIUS_TEST_SHADOW_REPORT, default under the system temp directory), summarised
 * at the end by cause.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PENDING = join(ROOT, "scripts/shadow-parity-pending.json");
const HARNESS = /\b(?:createSqliteD1Database|createMigratedSqlite|createSqliteTursoDatabase)\b/;
const MIGRATED = /\bcreateMigratedSqlite\(([^)]*)\)/g;
const SKIPPED = new Set(["node_modules", "dist", ".git", ".claude", "audit", ".turbo", ".wrangler", ".astro"]);
const CHUNK = 60;
/** Every statement runs twice, on a second engine over a connection. */
const PATIENCE = ["--testTimeout=240000", "--hookTimeout=240000"];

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

/**
 * Whether a test file builds a database the harness shadows: one at the current schema. A database stopped
 * at an older migration (`beforeMigration`) is never shadowed (packages/database/src/testing/sqlite-d1.ts),
 * so a migration test that builds only those would replay nothing.
 */
export function buildsShadowedDatabase(source) {
  if (!HARNESS.test(source)) return false;
  if (/\b(?:createSqliteD1Database|createSqliteTursoDatabase)\(/.test(source)) return true;
  const calls = [...source.matchAll(MIGRATED)];
  return calls.length === 0 || calls.some(([, options]) => !/\bbeforeMigration\b/.test(options));
}

/** Whether a test file says, with a reason, that this engine cannot shadow it. */
export function refusesShadow(source, provider) {
  const engine = provider === "postgres" ? "PostgreSQL" : "Turso";
  return new RegExp(`^// No (?:${engine} )?shadow: \\S.{9,}`, "m").test(source);
}

/** One line for why a statement or a test failed, without what changes from run to run. */
export function causeOf(entry) {
  const text = entry.reason + (entry.shadow?.message ? ` (${entry.shadow.message})` : "");
  return text.replace(/\s+/g, " ").replace(/\b[0-9a-f]{8}-[0-9a-f-]{27}\b|\b\d{9,}\b/g, "…").slice(0, 160).trim();
}

/**
 * What a run says about the list. `causes`: file → why it failed, for each file that failed;
 * `listed`: file → the causes its line names (null: never read, any cause will do).
 */
export function judge({ ran, causes, listed, exists }) {
  const fresh = [...causes.keys()].filter((file) => !(file in listed)).sort();
  const changed = [...causes].flatMap(([file, seen]) => (listed[file] ? seen.filter((cause) => !listed[file].includes(cause)).map((cause) => `${file}: ${cause}`) : [])).sort();
  const healed = Object.keys(listed).filter((file) => ran.has(file) && !causes.has(file)).sort();
  const gone = Object.keys(listed).filter((file) => !exists(file)).sort();
  const left = Object.fromEntries(Object.keys(listed).sort().filter((file) => !healed.includes(file) && !gone.includes(file))
    .map((file) => [file, causes.get(file) ?? listed[file]]));
  return { fresh, changed, healed, gone, left };
}

function testFiles(provider, directory = ROOT) {
  const found = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (SKIPPED.has(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...testFiles(provider, path));
    else if (/\.test\.ts$/.test(entry.name)) {
      const source = readFileSync(path, "utf8");
      if (buildsShadowedDatabase(source) && !refusesShadow(source, provider)) found.push(relative(ROOT, path));
    }
  }
  return found.sort();
}

function readPending() {
  return existsSync(PENDING) ? JSON.parse(readFileSync(PENDING, "utf8")) : {};
}

function readReport(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((entry) => entry.type !== "replayed");
}

function summarise(entries, reportPath) {
  const causes = new Map();
  for (const entry of entries) {
    const key = `${entry.type === "mismatch" ? "mismatch" : entry.kind}: ${causeOf(entry)}`;
    causes.set(key, (causes.get(key) ?? new Set()).add(entry.origin ?? entry.file));
  }
  const rows = [...causes].sort((a, b) => b[1].size - a[1].size);
  console.log(`\nShadow report (${reportPath}), by cause:`);
  for (const [cause, files] of rows.slice(0, 40)) console.log(`  ${String(files.size).padStart(4)} files  ${cause}`);
}

function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.provider === "postgres" && !process.env.SCALIUS_TEST_POSTGRES_URL) {
    throw new Error("The PostgreSQL shadow needs SCALIUS_TEST_POSTGRES_URL (a disposable server).");
  }
  const pending = readPending();
  const listed = pending[options.provider] ?? {};
  const files = options.files.length > 0 ? options.files : testFiles(options.provider);
  const scratch = mkdtempSync(join(tmpdir(), "scalius-shadow-"));
  const report = process.env.SCALIUS_TEST_SHADOW_REPORT ?? join(scratch, "report.jsonl");
  /** File → the first line of each of its failures, for a failure the report does not explain. */
  const failed = new Map();
  const ran = new Set();
  for (let start = 0; start < files.length; start += CHUNK) {
    const chunk = files.slice(start, start + CHUNK);
    const output = join(scratch, `results-${start}.json`);
    spawnSync("pnpm", ["exec", "vitest", "run", ...chunk, "--reporter=dot", "--reporter=json", `--outputFile.json=${output}`, ...PATIENCE], {
      cwd: ROOT,
      stdio: "inherit",
      env: { ...process.env, SCALIUS_TEST_SHADOW: options.provider, SCALIUS_TEST_SHADOW_REPORT: report },
    });
    if (!existsSync(output)) {
      for (const file of chunk) failed.set(file, ["the test run did not finish"]);
      continue;
    }
    for (const result of JSON.parse(readFileSync(output, "utf8")).testResults) {
      const file = relative(ROOT, result.name);
      ran.add(file);
      if (result.status === "passed") continue;
      const messages = [result.message, ...result.assertionResults.flatMap((test) => test.failureMessages ?? [])].filter(Boolean);
      failed.set(file, [...new Set(messages.map((message) => causeOf({ reason: `test: ${message.split("\n")[0]}` })))].slice(0, 3));
    }
  }

  const entries = readReport(report);
  const mismatches = new Map();
  for (const entry of entries) {
    const file = entry.origin ?? entry.file;
    if (entry.type === "mismatch") mismatches.set(file, (mismatches.get(file) ?? new Set()).add(causeOf(entry)));
  }
  const causes = new Map([...failed].map(([file, own]) => [file, [...(mismatches.get(file) ?? own)].sort()]));
  const { fresh, changed, healed, gone, left } = judge({ ran, causes, listed, exists: (file) => existsSync(join(ROOT, file)) });
  summarise(entries, report);
  console.log(`\n${options.provider}: ${ran.size} files run, ${failed.size} failing, ${Object.keys(listed).length} listed as not yet clean.`);

  if (options.update) {
    writeFileSync(PENDING, `${JSON.stringify({ ...pending, [options.provider]: left }, null, 2)}\n`);
    console.log(`Updated ${relative(ROOT, PENDING)}: ${Object.keys(left).length} files listed for ${options.provider}.`);
  }
  const say = (title, lines) => { if (lines.length > 0) console.error(`\n${title}\n  ${lines.join("\n  ")}`); };
  say(`New ${options.provider} parity failures (not on the list; fix them):`, fresh.map((file) => `${file}: ${causes.get(file).join(" | ")}`));
  if (!options.update) {
    say("Listed files that fail for a cause their line does not name:", changed);
    say("Listed files that pass now (take them off with --update):", healed);
    say("Listed files that no longer exist (take them off with --update):", gone);
  }
  process.exit(fresh.length > 0 || (!options.update && changed.length + healed.length + gone.length > 0) ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
