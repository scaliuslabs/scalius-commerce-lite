#!/usr/bin/env node
// The contract judge. The theme and app contract is provisional until 2.0.0: it
// may break between release candidates, and every break is written down. The
// baseline is the last release, the newest `v*` tag reachable from HEAD.
//
//   node scripts/contract-lock.mjs judge [--run <id>]
//       every sealed snapshot (contract/seals.ts) differs from the released one
//       only by lines its ledger accepts with entries written since the release
//       (contract/lock.ts), the entries the release holds are unchanged, every
//       file frozen at the release (theme goldens, replay bundles and their
//       expectations) is unchanged, and (with --run) every seal test of that run
//       generated exactly the committed snapshot. Exits 1 on any refusal.
//   node scripts/contract-lock.mjs breaking
//       print the release notes' "Breaking" rows: one per ledger entry written
//       since the last release. `pnpm release:check --notes` requires each row.
//
// Both take `--root <dir>` (default: this checkout).

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONTRACT_ADVISORIES_DIR, contractOpenBreaks, sha256Hex } from "../packages/shared/src/contract/lock.ts";
import { CONTRACT_LEDGERS, CONTRACT_SEALS } from "../packages/shared/src/contract/seals.ts";
import { comparePluginVersions } from "../packages/shared/src/plugins/versions.ts";

// The rules (comparators.ts and what it imports) use extensionless relative imports, as the bundlers do: resolve them to `.ts`.
registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (error) {
      if (!specifier.startsWith(".") || /\.[cm]?[jt]s$/.test(specifier)) throw error;
      try {
        return next(`${specifier}.ts`, context);
      } catch {
        return next(`${specifier}/index.ts`, context);
      }
    }
  },
});

const DEFAULT_ROOT = fileURLToPath(new URL("..", import.meta.url));
/** Where the theme document's goldens live (`v<n>/*.json`) and their upgraded outputs (`upgraded/v<n>/*.json`): never edited once released. */
export const GOLDENS_DIR = "packages/shared/src/storefront-theme/compat";
/** The replay sets (tests/replay/bundles.test.ts `SETS`): a bundle built against REPLAY_FREEZE or later, its expectations and its settings never change once released. */
export const REPLAY_SETS = ["internal/replay", "apps/api/src/plugins/testing/replay"];
/** The release from which the replay records bundles frozen (tests/replay/bundles.test.ts `FREEZE`). */
export const REPLAY_FREEZE = "2.0.0-rc.1";

function git(root, args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
}

/** A file's text at a commit, or null. */
function gitText(root, ref, path) {
  try {
    return git(root, ["show", `${ref}:${path}`]);
  } catch {
    return null;
  }
}

const RELEASE_TAG = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

/** The last release: the newest annotated `v<semver>` tag reachable from HEAD, or null (a lightweight tag is never a release). */
export function lastReleaseTag(root = DEFAULT_ROOT) {
  let tags = [];
  try {
    tags = git(root, ["for-each-ref", "--merged", "HEAD", "--format=%(objecttype) %(refname:strip=2)", "refs/tags/v*"]).split("\n")
      .flatMap((line) => (line.startsWith("tag ") && RELEASE_TAG.test(line.slice(4)) ? [line.slice(4)] : []));
  } catch {
    return null;
  }
  return tags.sort((left, right) => comparePluginVersions(right.slice(1), left.slice(1)))[0] ?? null;
}

/** A seal's snapshot and ledger as release `tag` holds them (contract/lock.ts `ReleasedSeal`). */
export function releasedSeal(root, tag, seal) {
  return { tag, text: gitText(root, tag, seal.path), ledger: JSON.parse(gitText(root, tag, seal.ledger) ?? "[]") };
}

const readJson = (root, path) => (existsSync(join(root, path)) ? JSON.parse(readFileSync(join(root, path), "utf8")) : null);

/** Every frozen file at a commit: the theme goldens and their upgraded outputs, and each replay bundle with its expectations and settings. */
export function frozenFilesAt(root, ref) {
  const listed = git(root, ["ls-tree", "-r", "--name-only", ref, "--", GOLDENS_DIR, ...REPLAY_SETS.map((set) => `${set}/expected/`)]).split("\n").filter(Boolean);
  const files = listed.filter((path) => new RegExp(`^${GOLDENS_DIR}/(?:upgraded/)?v\\d+/[^/]+\\.json$`).test(path));
  for (const set of REPLAY_SETS) {
    for (const bundle of JSON.parse(gitText(root, ref, `${set}/replay.json`) ?? "{}").bundles ?? []) {
      if (comparePluginVersions(bundle.builtAgainst, REPLAY_FREEZE) < 0) continue;
      const expectation = `${set}/expected/${bundle.id}-${bundle.version}@${bundle.builtAgainst}`;
      files.push(`${set}/${bundle.file}`, ...listed.filter((path) => path.startsWith(`${expectation}.`)), ...(bundle.settings ? [`${set}/${bundle.settings}`] : []));
    }
  }
  return [...new Set(files)];
}

/**
 * The private reference check (internal/reference-theme, stripped from the public copy) holds the rendered gate's
 * reference look to an outside theme's release, and skips where that release cannot be read. At a release it must not
 * skip: where the check is in the tree, the release its fixture names must be frozen under internal/replay.
 */
export function referenceReleaseProblems(root) {
  if (!existsSync(join(root, "internal"))) return [];
  const named = readJson(root, "internal/reference-theme/reference.json");
  if (!named) return ["The private tree has no internal/reference-theme/reference.json: the rendered gate's reference look is checked against the outside theme's release from there; restore it."];
  const release = existsSync(join(root, named.fixture)) ? /export const REFERENCE_RELEASE = "([^"]+)"/.exec(readFileSync(join(root, named.fixture), "utf8"))?.[1] : undefined;
  const bundles = readJson(root, "internal/replay/replay.json")?.bundles ?? [];
  if (release && bundles.some((bundle) => bundle.id === named.themeId && bundle.version === release)) return [];
  return [`The rendered gate's reference look names release ${release ?? "(none)"} of the outside theme, which is not frozen under internal/replay: freeze it first (node tests/replay/freeze.mjs add <zip> --set internal/replay --built-against <platform> --settings <file>), so the reference check runs at this release instead of skipping.`];
}

/** Where a seal test run records what each seal generated (seal.testing.ts writes it when SCALIUS_CONTRACT_RUN is set). */
export function runRecordsDir(root, run) {
  return join(root, "node_modules/.cache/contract-runs", run);
}

/** A seal test that did not run, or sealed a file it did not generate, leaves no matching record of the run. */
async function runProblems(root, run) {
  const problems = [];
  for (const { path } of CONTRACT_SEALS) {
    const record = join(runRecordsDir(root, run), `${(await sha256Hex(path)).slice(0, 16)}.json`);
    if (!existsSync(record)) {
      problems.push(`${path}: no seal test of run ${run} generated it.`);
      continue;
    }
    const generated = JSON.parse(readFileSync(record, "utf8"));
    const committed = existsSync(join(root, path)) ? await sha256Hex(readFileSync(join(root, path), "utf8")) : null;
    if (generated.path !== path || generated.sha256 !== committed) problems.push(`${path}: what the seal test generated in run ${run} is not the committed snapshot.`);
  }
  return problems;
}

/** Judges a tree against its last release (see the header). `lines` say what was judged; `problems` are refusals. */
export async function judge(root = DEFAULT_ROOT, { run = null, today = new Date().toISOString().slice(0, 10) } = {}) {
  const lines = [];
  const problems = [];
  if (git(root, ["rev-parse", "--is-shallow-repository"]).trim() === "true") return { tag: null, lines, problems: ["This is a shallow clone: the judge reads the last release tag (git fetch --tags --unshallow)."] };
  const tag = lastReleaseTag(root);
  if (!tag) return { tag, lines, problems: ["No annotated v* release tag is reachable from HEAD: fetch them (git fetch --tags)."] };
  lines.push(`Judged against ${tag}, the last release (the contract is provisional until 2.0.0; every break is ledgered).`);
  const { CONTRACT_COMPARATORS } = await import("../packages/shared/src/contract/comparators.ts");
  const advisory = (id) => (/^[\w-]+$/.test(id) && existsSync(join(root, CONTRACT_ADVISORIES_DIR, `${id}.md`)) ? readFileSync(join(root, CONTRACT_ADVISORIES_DIR, `${id}.md`), "utf8") : null);
  for (const seal of CONTRACT_SEALS) {
    if (!existsSync(join(root, seal.path))) {
      problems.push(`${seal.path}: a sealed snapshot is missing.`);
      continue;
    }
    const current = readFileSync(join(root, seal.path), "utf8");
    const released = releasedSeal(root, tag, seal);
    const open = await contractOpenBreaks({
      snapshot: seal.snapshot, committed: current, current, breakingChanges: CONTRACT_COMPARATORS[seal.path],
      ledger: readJson(root, seal.ledger) ?? [], released, advisory, today,
    });
    // A ledger's history refusal is the same for every seal it holds: named once, by the ledger.
    for (const entry of open) problems.push(`${entry.refused && !entry.from ? seal.ledger : seal.path}: ${entry.change}${entry.refused ? ` (${entry.refused})` : ` (no entry in ${seal.ledger} since ${tag} accepts it)`}`);
    lines.push(`  seal    ${seal.path}: ${released.text === null ? `new since ${tag}` : released.text === current ? "unchanged" : open.length === 0 ? "moved; every change line is ledgered" : "refused"}`);
  }
  const frozen = frozenFilesAt(root, tag);
  let changed = 0;
  for (const path of frozen) {
    if (!existsSync(join(root, path))) {
      // The public export carries no internal/: its frozen files are not in that copy.
      if (!path.startsWith("internal/")) problems.push(`${path}: a file frozen at ${tag} was removed.`);
      continue;
    }
    if (git(root, ["hash-object", "--", path]).trim() !== git(root, ["rev-parse", `${tag}:${path}`]).trim()) {
      changed += 1;
      problems.push(`${path}: a file frozen at ${tag} changed (a released theme golden or replay bundle never changes: add a new one).`);
    }
  }
  lines.push(`  frozen  ${frozen.length} files at ${tag}, ${changed ? `${changed} changed` : "none changed"}`);
  problems.push(...referenceReleaseProblems(root));
  if (run !== null) {
    const missing = await runProblems(root, run);
    problems.push(...missing);
    if (missing.length === 0) lines.push(`  run     every seal test of run ${run} generated its committed snapshot`);
  }
  return { tag, lines, problems: [...new Set(problems)] };
}

/** Who a sealed snapshot's break reaches, for the release notes. */
const WHO = [[/^\.\/abi\./, "App"], [/^stable-operations/, "App API"], [/^events\./, "Webhooks"], [/refusal-census/, "App and theme"], [/./, "Theme"]];
const cell = (text) => String(text).replace(/\s+/g, " ").replaceAll("|", "\\|").trim();

/** The release notes' "Breaking" rows: one per ledger entry written since the last release. */
export function breakingRows(root = DEFAULT_ROOT) {
  const tag = lastReleaseTag(root);
  return CONTRACT_LEDGERS.flatMap((path) => {
    const since = (readJson(root, path) ?? []).slice(tag ? JSON.parse(gitText(root, tag, path) ?? "[]").length : 0);
    return since.map((entry) => {
      const who = WHO.find(([pattern]) => pattern.test(entry.snapshot))[1];
      const kind = entry.type === "security" ? ` (security, ${entry.advisory?.id ?? "no advisory"})` : entry.type === "wording" ? " (wording)" : "";
      return `| ${who} | \`${cell(entry.snapshot)}\`: ${cell(entry.change)}${kind} | ${cell(entry.reason)} |`;
    });
  });
}

function flag(args, name) {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] ?? "" : null;
}

async function main(args) {
  const root = resolve(flag(args, "--root") ?? DEFAULT_ROOT);
  if (args[0] === "judge") {
    const { lines, problems } = await judge(root, { run: flag(args, "--run") });
    for (const line of lines) console.log(line);
    for (const problem of problems) console.error(`refused: ${problem}`);
    return problems.length === 0 ? 0 : 1;
  }
  if (args[0] === "breaking") {
    const rows = breakingRows(root);
    console.log(`Breaking since ${lastReleaseTag(root) ?? "(no release tag)"}: ${rows.length} ledger entries.\n\n| Who | What changed | Why |\n| --- | --- | --- |`);
    for (const row of rows) console.log(row);
    return 0;
  }
  console.error("Usage: node scripts/contract-lock.mjs judge [--run <id>] | breaking   [--root <dir>]");
  return 2;
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2));
}
