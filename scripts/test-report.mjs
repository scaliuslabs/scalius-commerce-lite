/**
 * The suite's own results, kept for the rulebook proof: `pnpm test --report-dir <dir>`
 * (scripts/test-runner.mjs) writes, per pass, Vitest's JSON report (`<pass>.json`) and
 * `<pass>.meta.json`: the pass's exit status, the tree it ran on (HEAD plus a digest of
 * `git diff HEAD` and the untracked files) and the env that changes what a test proves.
 * `node rules/cli.mjs verify --report <dir>` judges the rules' citations from them and
 * refuses a report of another tree, Node or argument list instead of trusting it.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";

/** Arguments a reported run may carry: they change how results print, never which tests run or how often. */
const HARMLESS_ARG = /^--(?:reporter=\S+|silent)$/u;

/**
 * The tree a run sees: HEAD, the diff of the working tree against it, and every untracked,
 * unignored file's content. `exclude` leaves out repository paths (the report's own folder).
 */
export function treeDigest(root, { exclude = [] } = {}) {
  const git = (args, input) => execFileSync("git", args, { cwd: root, input, maxBuffer: 1 << 30 });
  const hash = createHash("sha256");
  hash.update(git(["rev-parse", "HEAD"]));
  hash.update(git(["diff", "HEAD", "--binary", "--no-ext-diff", "--no-color", "--no-renames"]));
  const skipped = exclude.map((path) => path.replace(/\/+$/u, ""));
  const untracked = git(["ls-files", "--others", "--exclude-standard", "-z"]).toString("utf8").split("\0")
    .filter((file) => file && !skipped.some((path) => file === path || file.startsWith(`${path}/`)))
    .sort();
  const files = untracked.filter((file) => !file.endsWith("/"));
  hash.update(untracked.join("\0"));
  if (files.length > 0) hash.update(git(["hash-object", "--stdin-paths"], files.join("\n")));
  return hash.digest("hex");
}

/** The env a report records: what decides whether a test runs, and how deep. */
export function reportEnv(env = process.env) {
  return {
    node: process.version,
    postgres: Boolean(env.SCALIUS_TEST_POSTGRES_URL?.trim()),
    tier: env.SCALIUS_TEST_TIER || null,
    vars: Object.fromEntries(Object.keys(env).filter((name) => name.startsWith("DVC_")).sort().map((name) => [name, env[name]])),
  };
}

/** A repository-relative path for `dir` when it lies inside `root`, so the tree digest leaves it out. */
export function insideRepo(root, dir) {
  const path = relative(root, resolve(dir)).split("\\").join("/");
  return path && !path.startsWith("..") ? [path] : [];
}

/**
 * The passes a report folder holds: `[{ pass, meta, report }]`, and `problems`, each a
 * reason the report may not be trusted for this tree. A pass whose run wrote no JSON is a
 * problem, not an empty pass: its files would otherwise be judged as never collected.
 */
export function readSuiteReport(dir, { root, tree = treeDigest(root, { exclude: insideRepo(root, dir) }), node = process.version } = {}) {
  const problems = [];
  if (!existsSync(dir)) return { passes: [], problems: [`no report folder ${dir}: run the suite with --report-dir ${dir} first`] };
  const metas = readdirSync(dir).filter((name) => name.endsWith(".meta.json")).sort();
  if (metas.length === 0) problems.push(`${dir} holds no <pass>.meta.json: run the suite with --report-dir ${dir}`);
  const passes = [];
  for (const name of metas) {
    const meta = JSON.parse(readFileSync(join(dir, name), "utf8"));
    const label = `the ${meta.pass} pass`;
    if (meta.tree !== tree) problems.push(`${label} ran on another tree (HEAD ${String(meta.head).slice(0, 10)}, digest ${String(meta.tree).slice(0, 12)}); this tree's digest is ${tree.slice(0, 12)}: run the suite again`);
    if (meta.env?.node !== node) problems.push(`${label} ran on Node ${meta.env?.node}, this is ${node}`);
    const unsafe = (meta.args ?? []).filter((arg) => !HARMLESS_ARG.test(arg));
    if (unsafe.length > 0) problems.push(`${label} ran with ${unsafe.join(" ")}: a proof is judged only from a whole, unfiltered run`);
    const output = join(dir, `${meta.pass}.json`);
    if (!existsSync(output)) {
      problems.push(`${label} wrote no JSON report (exit ${meta.exit})`);
      continue;
    }
    passes.push({ pass: meta.pass, meta, report: JSON.parse(readFileSync(output, "utf8")) });
  }
  return { passes, problems };
}
