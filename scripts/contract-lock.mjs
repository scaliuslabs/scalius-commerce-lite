#!/usr/bin/env node
// The contract lock: what every gated snapshot of the theme and app contract
// was at the freeze (`contract.lock.json`), the typing of the break ledgers it
// relies on, and the judge that holds a tree to it. The entry rule is
// packages/shared/src/contract/lock.ts; the seals and their ledgers are
// contract/seals.ts; their rules are contract/comparators.ts.
//
//   node scripts/contract-lock.mjs classify
//       give every untyped ledger entry its type (growth when its change or
//       reason says it only adds, else pre-lock); a typed entry is left as it
//       is. Re-runnable: run it again after a merge brings untyped entries.
//       After the lock it refuses: an entry written then is typed by hand.
//   node scripts/contract-lock.mjs --write [--allow-no-replay]
//       write contract.lock.json on a freeze release's commit (lock.ts
//       CONTRACT_FREEZE_RELEASES; every sealed file committed, every ledger
//       entry typed, a replay bundle built against this release frozen, and
//       where the private reference check is in the tree, the outside theme
//       release it names frozen: referenceReleaseProblems; `judge` refuses the
//       same at or past the freeze). The first lock is written at the first
//       freeze release, over no lock. A later freeze release re-freezes: over
//       the anchored lock of an earlier freeze, pinned, only when every change
//       since that lock passes this tree's rules (a re-freeze moves the anchor,
//       it never accepts a break) and the contract version holds; the new lock
//       records the anchor it replaces (`previous`), and the pin is removed for
//       the new tag's. Refuses at any other release.
//   node scripts/contract-lock.mjs anchor
//       right after tagging the freeze commit: write contract.anchor.json (the
//       freeze tag's name, its commit id and the lock's sha256) for the owner
//       to commit. Refuses unless the tag is the trusted freeze tag carrying
//       this tree's lock, and once the file exists.
//   node scripts/contract-lock.mjs judge [--run <id>] [--freeze-commit]
//       the release and CI command. The anchor is the freeze tag of the lock
//       this tree carries, v<lock.platform> (annotated, its commit at that
//       version, carrying the lock, reachable from HEAD, and once pinned
//       exactly the tag, commit and lock contract.anchor.json names). The judge
//       checks the tag's scripts and rules out into a temporary folder and
//       runs THAT script against this tree (`verify --root <this tree>
//       --verdict <file>`) in a clean environment, and reads its verdict from
//       the file it writes after deciding. With no anchor it refuses whenever
//       the freeze is known here (a freeze tag reachable, the pin committed, or
//       a version at or past the first freeze), except with `--freeze-commit`
//       on the one commit that writes the lock (adds it, or replaces the
//       anchored lock at a re-freeze), before its tag and pin exist ("not yet
//       anchored"). It also refuses a tree that states a freeze release its
//       lock is older than (a re-freeze pending), and one that carries an
//       older lock than the newest freeze tag reachable from it. A freeze tag
//       past the first is trusted only with its whole chain, checked every
//       time it anchors: signed (by the key the replaced anchor's pin names,
//       once one does; the first freeze, unsigned, is trusted by its pin), its
//       lock recording the anchor it replaces, pinned in its parent, every
//       change since that lock passing the rules at the tag, and the lock
//       exactly what the tag's commit writes, back to the first freeze.
//   node scripts/contract-lock.mjs verify [--run <id>] [--verify-signatures] [--freeze-commit] [--verdict <file>]
//       judge this tree with this script: the lock is the anchor's byte for
//       byte, every seal of the registry and of the lock is there, each
//       snapshot differs from the locked one only as the ledgers allow, by the
//       rules loaded from the anchor, every frozen file the anchor holds is
//       unchanged, and (with --run) every seal test of that run generated
//       exactly the committed snapshot. Exits 1 on any refusal.
//   node scripts/contract-lock.mjs notes <release notes file>
//       refuse release notes that do not name the advisory of every security
//       entry, and the error code of every wording entry, added since the last
//       release tag.
//
// Threat model. In scope: an honest but hurried author, human or agent, who
// wants a green run. The easy road to green must never be a break: no entry
// type that waves a change through, no lock that can be dropped or rewritten
// casually, no rule that can be weakened in the same change, no prover whose
// mistake is silent, no flag that turns the check off. Out of scope: a
// maintainer who forges or moves release tags, patches a dependency (the
// TypeScript the SDK seal parses with is this checkout's; dependency pinning
// is not built here), or fakes the tests' run records. Protection for those:
// only the owner can create or move `v*` tags (a repository ruleset), release
// tags are signed, and the release is judged by the command in the runbook.
//
// What a tree cannot weaken, and what it can. The rules and the verify run
// from the anchor tag's archive; the link into a re-freeze (every change since
// the lock it replaces, its pin, its signer) runs from the archive of the
// freeze it replaces (`link`, chainJudgements), so a re-freeze commit that
// weakens this script's checks is still judged by the previous freeze's. The
// residuals, plainly: (1) the rc.1 -> rc.2 link has no archived judge before
// it (rc.1's script knows no re-freeze), so rc.2's own script admits it: the
// owner's review of `git diff v2.0.0-rc.1 <commit> -- <judge sources>` and the
// remote `v*` tag ruleset are its only gates. (2) The dispatcher that starts
// the archived runs (judgeWithAnchor, chainJudgements; ci-local.mjs and
// release-check.mjs call it) is this tree's code, so a tree that stubs it
// passes its own judge locally, tagged or not; only the remote tag ruleset
// keeps such a tag off origin. For a second check the owner runs the `link`
// command of a reviewed copy of this script kept outside the repository (an
// extracted `git archive` of scripts and packages/shared/src) on the commit:
// `node <copy>/scripts/contract-lock.mjs link --ref <commit> --root <repo>`.
//
// Every command takes `--root <dir>` (default: this checkout).

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CONTRACT_ADVISORIES_DIR, CONTRACT_FIRST_FREEZE, CONTRACT_FREEZE_RELEASES, classifyLedgerEntry, ledgerDigest, lockedFile, sha256Hex } from "../packages/shared/src/contract/lock.ts";
import { CONTRACT_JUDGE, CONTRACT_LEDGERS, CONTRACT_SEALS } from "../packages/shared/src/contract/seals.ts";
import { PLUGIN_API_VERSION, SCALIUS_PLATFORM_VERSION, SUPPORTED_PLUGIN_API_VERSIONS } from "../packages/shared/src/plugins/api-version.ts";
import { comparePluginVersions } from "../packages/shared/src/plugins/versions.ts";

export const LOCK_FILE = "contract.lock.json";
/** The break ledgers (contract/seals.ts). */
export const LEDGERS = CONTRACT_LEDGERS;
/** The compatibility-ruled snapshots (contract/seals.ts): after the lock each may change only as its ledger allows. */
export const SEALS = CONTRACT_SEALS.map((seal) => seal.path);
/** Where the theme document's goldens live (`v<n>/*.json`) and their upgraded outputs (`upgraded/v<n>/*.json`): never edited once committed. */
export const GOLDENS_DIR = "packages/shared/src/storefront-theme/compat";
/** The replay sets (tests/replay/bundles.test.ts `SETS`). */
export const REPLAY_SETS = ["internal/replay", "apps/api/src/plugins/testing/replay"];
/** The first freeze (lock.ts): the lock is required from it on, and every replay bundle built against it or later is frozen (tests/replay/bundles.test.ts `FREEZE` equals it). */
export const FREEZE = CONTRACT_FIRST_FREEZE;
/** Every freeze release, oldest first (lock.ts CONTRACT_FREEZE_RELEASES): only these write a lock. */
export const FREEZES = CONTRACT_FREEZE_RELEASES;

/** A freeze release's tag. */
export const freezeTag = (release) => `v${release}`;

/** The freeze in force for a tree stating `platform`: the newest freeze release at or below it (null before the first). */
export function freezeAt(platform) {
  return [...FREEZES].reverse().find((release) => comparePluginVersions(release, platform) <= 0) ?? null;
}
/** The lock's modules the judge loads with the rules (lock.ts holds the entry rule). */
const JUDGE_ENTRIES = [CONTRACT_JUDGE, "packages/shared/src/contract/lock.ts"];

const DEFAULT_ROOT = fileURLToPath(new URL("..", import.meta.url));

/**
 * The lock's key for a file. Under `internal/` (stripped from the public
 * export, and it may name a customer) the key is the folder and a digest of
 * the name, so the public lock names no private file.
 */
export async function lockKey(path) {
  if (!path.startsWith("internal/")) return path;
  const [top, set] = path.split("/");
  return `${top}/${set}/#${(await sha256Hex(path)).slice(0, 16)}`;
}

/** Every `.json` file under a folder's `v<n>` folders. */
function versionedJson(root, dir) {
  const at = join(root, dir);
  if (!existsSync(at)) return [];
  return readdirSync(at).filter((name) => /^v\d+$/.test(name)).sort()
    .flatMap((version) => readdirSync(join(at, version)).filter((name) => name.endsWith(".json")).sort().map((file) => `${dir}/${version}/${file}`));
}

/** Every frozen file at this tree: the theme goldens and their upgraded outputs, and each replay bundle built against FREEZE or later with its expectation, its re-freezes and additions, and its replay settings. */
export function frozenFiles(root = DEFAULT_ROOT) {
  const files = [...versionedJson(root, GOLDENS_DIR), ...versionedJson(root, `${GOLDENS_DIR}/upgraded`)];
  for (const set of REPLAY_SETS) {
    const listed = join(root, set, "replay.json");
    if (!existsSync(listed)) continue;
    for (const bundle of JSON.parse(readFileSync(listed, "utf8")).bundles ?? []) {
      if (comparePluginVersions(bundle.builtAgainst, FREEZE) < 0) continue;
      const expectation = `${bundle.id}-${bundle.version}@${bundle.builtAgainst}`;
      // Beside it: its re-freezes for other runtimes and the units it gained later (`.added-<n>`), frozen once written.
      const refreezes = existsSync(join(root, set, "expected")) ? readdirSync(join(root, set, "expected")).filter((name) => name.startsWith(`${expectation}.runtime-`) || name.startsWith(`${expectation}.added-`)).sort() : [];
      files.push(`${set}/${bundle.file}`, `${set}/expected/${expectation}.json`, ...refreezes.map((name) => `${set}/expected/${name}`), ...(bundle.settings ? [`${set}/${bundle.settings}`] : []));
    }
  }
  // Several releases may name one replay settings file: it is frozen once.
  return [...new Set(files)];
}

function readLedger(root, path) {
  const file = join(root, path);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
}

export function readLock(root = DEFAULT_ROOT) {
  const file = join(root, LOCK_FILE);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
}

function git(root, args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
}

/** A git blob's text by its id (a locked snapshot), or null when this clone does not hold it. */
function blobText(root, blob) {
  if (!/^[0-9a-f]{40}$/.test(blob)) return null;
  try {
    return git(root, ["cat-file", "blob", blob]);
  } catch {
    return null;
  }
}

function gitText(root, ref, path) {
  try {
    return git(root, ["show", `${ref}:${path}`]);
  } catch {
    return null;
  }
}

/**
 * Types every untyped entry of every ledger (lock.ts `classifyLedgerEntry`):
 * the type is added after the entry's other keys, so a merge that brings
 * untyped entries is resolved by running this again. After the lock an
 * untyped entry is a reviewer's to type: it is listed and nothing is written.
 */
export function classifyLedgers(root = DEFAULT_ROOT) {
  const lock = readLock(root);
  const results = [];
  for (const path of LEDGERS) {
    const entries = readLedger(root, path);
    if (!entries) continue;
    const before = lock?.ledgers[path]?.entries ?? (lock ? 0 : entries.length);
    const counts = { growth: 0, "pre-lock": 0, already: 0 };
    const refused = [];
    const typed = entries.map((entry, index) => {
      if (entry.type !== undefined) {
        counts.already += 1;
        return entry;
      }
      if (lock && index >= before) {
        refused.push(entry);
        return entry;
      }
      const type = classifyLedgerEntry(entry);
      counts[type] += 1;
      return { ...entry, type };
    });
    if (refused.length === 0 && counts.growth + counts["pre-lock"] > 0) writeFileSync(join(root, path), `${JSON.stringify(typed, null, 1)}\n`);
    results.push({ path, entries: entries.length, ...counts, refused });
  }
  return results;
}

/** Whether a replay bundle built against `release` or later is frozen here (tests/replay: one is frozen at each freeze). */
function replayFrozenAt(root, release) {
  return REPLAY_SETS.some((set) => {
    const listed = join(root, set, "replay.json");
    return existsSync(listed) && (JSON.parse(readFileSync(listed, "utf8")).bundles ?? []).some((bundle) => comparePluginVersions(bundle.builtAgainst, release) >= 0);
  });
}

/** The lock for this tree (refuses an untyped ledger entry, a sealed file missing or not committed as it is). `previous`: the anchor a re-freeze replaces. */
export async function buildLock(root = DEFAULT_ROOT, { allowNoReplay = false, platform = SCALIUS_PLATFORM_VERSION, contractVersion = PLUGIN_API_VERSION, previous = null } = {}) {
  const problems = [];
  const seals = {};
  const frozen = {};
  const ledgers = {};
  const frozenList = frozenFiles(root);
  if (!allowNoReplay && !replayFrozenAt(root, platform)) {
    problems.push(`No replay bundle is built against ${platform} or later: freeze this release's first (node tests/replay/freeze.mjs fixtures, then SCALIUS_REPLAY_WRITE=1 pnpm exec vitest run tests/replay/bundles.test.ts), or pass --allow-no-replay.`);
  }
  const files = [...SEALS, ...frozenList];
  for (const path of files) {
    if (!existsSync(join(root, path))) problems.push(`${path} is missing.`);
  }
  if (problems.length === 0) {
    const dirty = git(root, ["status", "--porcelain", "--", ...files, ...LEDGERS]).trim();
    if (dirty) problems.push(`Commit these first (the lock reads each file back from git by its blob):\n${dirty}`);
  }
  for (const path of LEDGERS) {
    const entries = readLedger(root, path);
    if (!entries) continue;
    const untyped = entries.filter((entry) => entry.type === undefined).length;
    if (untyped > 0) problems.push(`${path}: ${untyped} entries have no type (run node scripts/contract-lock.mjs classify first; after a lock, type them by hand).`);
    ledgers[path] = { entries: entries.length, sha256: await ledgerDigest(entries) };
  }
  if (problems.length > 0) return { problems };
  for (const path of SEALS) seals[path] = await lockedFile(readFileSync(join(root, path)));
  for (const path of frozenList) frozen[await lockKey(path)] = await lockedFile(readFileSync(join(root, path)));
  return { problems, lock: { lock: 1, platform, contractVersion, ...(previous ? { previous } : {}), seals, frozen, ledgers } };
}

/** A lock's text as written to contract.lock.json. */
const lockText = (lock) => `${JSON.stringify(lock, null, 1)}\n`;

/**
 * The private reference check (internal/reference-theme, stripped from the public copy) holds the rendered gate's
 * reference look to an outside theme's release, and skips where that release cannot be read. At a release it must not
 * skip: where the check is in the tree, the release its fixture names must be frozen under internal/replay.
 */
export function referenceReleaseProblems(root) {
  const named = join(root, "internal/reference-theme/reference.json");
  // The public copy has no `internal/`: nothing to hold. The private tree always carries the check: its absence is refused.
  if (!existsSync(join(root, "internal"))) return [];
  if (!existsSync(named)) return ["The private tree has no internal/reference-theme/reference.json: the rendered gate's reference look is checked against the outside theme's release from there; restore it."];
  const { themeId, fixture } = JSON.parse(readFileSync(named, "utf8"));
  const release = existsSync(join(root, fixture)) ? /export const REFERENCE_RELEASE = "([^"]+)"/.exec(readFileSync(join(root, fixture), "utf8"))?.[1] : undefined;
  const listed = join(root, "internal/replay/replay.json");
  const bundles = existsSync(listed) ? JSON.parse(readFileSync(listed, "utf8")).bundles ?? [] : [];
  if (release && bundles.some((bundle) => bundle.id === themeId && bundle.version === release)) return [];
  return [`The rendered gate's reference look names release ${release ?? "(none)"} of the outside theme, which is not frozen under internal/replay: freeze it first (node tests/replay/freeze.mjs add <zip> --set internal/replay --built-against <platform> --settings <file>), so the reference check runs at this release instead of skipping.`];
}

/** A file's bytes at a commit, or null. */
function gitBytes(root, ref, path) {
  try {
    return execFileSync("git", ["show", `${ref}:${path}`], { cwd: root, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 512 * 1024 * 1024 });
  } catch {
    return null;
  }
}

/** JSON text, or null. */
function parsedJson(text) {
  try {
    return text === null ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

/** A value as JSON with every object's keys in one order: two locks compare by what they say, not the order they were written in. */
const canonicalJson = (value) => JSON.stringify(value, (_key, inner) => (inner && typeof inner === "object" && !Array.isArray(inner)
  ? Object.fromEntries(Object.entries(inner).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))) : inner));

/**
 * Every module the judge of a tree or commit runs: this script and what it imports (the seal registry, the
 * versions), and the judge's rules (comparators.ts, lock.ts) with what they import. What a freeze tag's
 * judge runs is exactly these files at the tag (`git archive` of scripts and packages/shared/src).
 */
export function judgeSources(root, ref) {
  const read = (path) => (ref ? gitText(root, ref, path) : existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : null);
  const queue = ["scripts/contract-lock.mjs", ...JUDGE_ENTRIES];
  const seen = new Set();
  while (queue.length > 0) {
    const path = queue.shift();
    if (seen.has(path)) continue;
    seen.add(path);
    const text = read(path);
    if (text === null) continue;
    for (const specifier of importsOf(text)) {
      if (!specifier.startsWith(".")) continue;
      const base = posix.normalize(posix.join(posix.dirname(path), specifier));
      const target = [`${base}.ts`, base, `${base}/index.ts`].find((candidate) => read(candidate) !== null);
      if (target) queue.push(target);
    }
  }
  return [...seen].sort();
}

/** The judge's modules that differ between two commits (what the owner signs at a re-freeze). */
function judgeChanges(root, fromRef, toRef) {
  return [...new Set([...judgeSources(root, fromRef), ...judgeSources(root, toRef)])].sort().filter((path) => gitText(root, fromRef, path) !== gitText(root, toRef, path));
}

/** Whether a replay bundle built against `release` or later is frozen at a commit. */
function replayFrozenAtRef(root, ref, release) {
  return REPLAY_SETS.some((set) => (parsedJson(gitText(root, ref, `${set}/replay.json`))?.bundles ?? []).some((bundle) => comparePluginVersions(bundle.builtAgainst, release) >= 0));
}

/** The lock a commit writes: its seals, frozen files and ledgers, read from git, with `previous` as given. Null when a sealed or frozen file is missing there. */
async function lockAt(root, ref, previous) {
  const seals = {};
  for (const path of SEALS) {
    const bytes = gitBytes(root, ref, path);
    if (bytes === null) return null;
    seals[path] = await lockedFile(bytes);
  }
  const frozen = {};
  for (const path of frozenFilesAt(root, ref)) {
    const bytes = gitBytes(root, ref, path);
    if (bytes === null) return null;
    frozen[await lockKey(path)] = await lockedFile(bytes);
  }
  const ledgers = {};
  for (const path of LEDGERS) {
    const entries = parsedJson(gitText(root, ref, path));
    if (entries) ledgers[path] = { entries: entries.length, sha256: await ledgerDigest(entries) };
  }
  const versions = gitText(root, ref, "packages/shared/src/plugins/api-version.ts");
  return { lock: 1, platform: platformIn(versions), contractVersion: versions?.match(/PLUGIN_API_VERSION = "([^"]+)"/)?.[1] ?? null, ...(previous ? { previous } : {}), seals, frozen, ledgers };
}

/**
 * What stands between the tree at `ref` and replacing `previous` (the anchored lock of an earlier freeze,
 * whose tag and commit `anchor` names) with a lock written there: the contract version holds, and every
 * change since `previous` passes the rules at `ref` as the seals judge it after a lock (each seal still
 * sealed; each difference from the locked snapshot a line no rule writes, or covered by a security or
 * wording entry written after that lock; the entries before it untouched), and every file frozen then is
 * still as it was. Read from git at `ref`, so the same judgement holds at `--write` (HEAD), on the
 * re-freeze commit (`--freeze-commit`) and at its tag, every time the tag anchors a judge. A re-freeze
 * moves the anchor and the rules it holds; it never accepts a break. What the owner signs is named
 * apart (rulesChangedLine), so a commit that stubs this check still shows that it changed it.
 */
async function refreezeProblems(root, ref, previous, anchor, { contractVersion }) {
  const problems = [];
  if (contractVersion !== previous.contractVersion) {
    problems.push(`A re-freeze keeps the contract version (${previous.contractVersion}, here ${contractVersion}): a new contract version needs per-version snapshots and the host adapter first (promise.md, Versions).`);
  }
  const judge = await loadJudge(root, ref);
  const advisory = (id) => (/^[\w-]+$/.test(id) ? gitText(root, ref, `${CONTRACT_ADVISORIES_DIR}/${id}.md`) : null);
  const sealed = new Map(CONTRACT_SEALS.map((seal) => [seal.path, seal]));
  for (const path of Object.keys(previous.seals)) {
    const seal = sealed.get(path);
    if (!seal) {
      problems.push(`${path}: sealed by the ${previous.platform} lock, and no longer a seal (contract/seals.ts): a seal never leaves.`);
      continue;
    }
    const current = gitText(root, ref, path);
    if (current === null) {
      problems.push(`${path}: a sealed snapshot is missing.`);
      continue;
    }
    const open = await judge.lock.contractOpenBreaks({
      snapshot: seal.snapshot, path, ledgerPath: seal.ledger, committed: current, current,
      breakingChanges: judge.comparators.CONTRACT_COMPARATORS[path] ?? (() => [`${path}: the rules at this commit have none for it.`]),
      ledger: parsedJson(gitText(root, ref, seal.ledger)) ?? [], lock: previous,
      lockedText: async (blob) => blobText(root, blob),
      supportedVersions: SUPPORTED_PLUGIN_API_VERSIONS, advisory, today: new Date().toISOString().slice(0, 10),
    });
    for (const entry of open) problems.push(`${path}: since the ${previous.platform} lock: ${entry.change}${entry.refused ? ` (${entry.refused})` : " (no entry accepts it under these rules)"}`);
  }
  const present = new Map();
  for (const path of frozenFilesAt(root, ref)) present.set(await lockKey(path), path);
  for (const [key, locked] of Object.entries(previous.frozen)) {
    const path = present.get(key) ?? (key.includes("#") ? null : key);
    const bytes = path === null ? null : gitBytes(root, ref, path);
    if (bytes === null) problems.push(`${key}: frozen by the ${previous.platform} lock, and gone.`);
    else if (await sha256Hex(bytes) !== locked.sha256) problems.push(`${key}: frozen by the ${previous.platform} lock, and changed.`);
  }
  for (const [path, atLock] of Object.entries(previous.ledgers)) {
    const entries = parsedJson(gitText(root, ref, path));
    if (!entries) problems.push(`${path}: a ledger of the ${previous.platform} lock is missing.`);
    else if (await ledgerDigest(entries.slice(0, atLock.entries)) !== atLock.sha256) problems.push(`${path}: the ${atLock.entries} entries recorded at the ${previous.platform} lock changed.`);
  }
  return problems;
}

/** The line the owner reviews before signing a re-freeze: every module of the judge that changed since the anchor it replaces. */
function rulesChangedLine(root, anchor, ref) {
  const changed = judgeChanges(root, anchor.commit, ref);
  return `  rules   changed since ${anchor.tag}: ${changed.length ? changed.join(", ") : "none"}`;
}

/**
 * Writes the lock at a freeze release. The first lock: at the first freeze release, over no lock. A
 * re-freeze: at a later freeze release, over the anchored, pinned lock of an earlier one, with a replay
 * bundle built against it frozen, only when refreezeProblems finds nothing at HEAD (the release bump
 * committed); the new lock records the replaced anchor's pin (`previous`) and the pin is removed (the new
 * tag gets its own, `anchor`). Never at any other release.
 */
export async function writeLock(root = DEFAULT_ROOT, { allowNoReplay = false, platform = SCALIUS_PLATFORM_VERSION, contractVersion = PLUGIN_API_VERSION, verifySignatures } = {}) {
  if (!FREEZES.includes(platform)) return { problems: [`A lock is written only at a freeze release (lock.ts CONTRACT_FREEZE_RELEASES: ${FREEZES.join(", ")}); this is ${platform}.`] };
  const existing = readLock(root);
  const lines = [];
  let previous = null;
  if (!existing) {
    if (platform !== FREEZE) return { problems: [`The lock is first written at the freeze release ${FREEZE}; this is ${platform}, and ${LOCK_FILE} is missing: restore it (git show <the newest freeze tag>:${LOCK_FILE}).`] };
  } else {
    if (comparePluginVersions(platform, existing.platform) <= 0) {
      return { problems: [`${LOCK_FILE} is locked at ${existing.platform}: a lock is written once per freeze release, and a later one re-freezes (audit/OPERATIONAL_RUNBOOK.md, "Re-freeze"); ${platform} is not past it.`] };
    }
    const { anchor, problems } = await resolveAnchorAt(root, existing.platform, { verifySignatures });
    const pin = readAnchorPin(root);
    if (!anchor || !pin) return { problems: problems.length ? problems : [`A re-freeze replaces an anchored lock: ${freezeTag(existing.platform)} is not here, or ${ANCHOR_FILE} does not pin it yet (node scripts/contract-lock.mjs anchor).`] };
    if (allowNoReplay) return { problems: ["--allow-no-replay is for the first lock only: a re-freeze freezes a replay bundle built against its release (the runbook's Re-freeze, step 2)."] };
    if (platformIn(gitText(root, "HEAD", "packages/shared/src/plugins/api-version.ts")) !== platform) return { problems: [`Commit the release bump to ${platform} first: a re-freeze is judged at HEAD.`] };
    if (readFileSync(join(root, LOCK_FILE), "utf8") !== anchor.text || gitText(root, "HEAD", LOCK_FILE) !== anchor.text) return { problems: [`${LOCK_FILE} is not the lock ${anchor.tag} carries, byte for byte (here and at HEAD): a re-freeze replaces the anchored lock as it is.`] };
    lines.push(rulesChangedLine(root, anchor, "HEAD"));
    const refused = await refreezeProblems(root, "HEAD", existing, anchor, { contractVersion });
    if (refused.length > 0) return { problems: refused, lines };
    previous = pin;
  }
  const reference = referenceReleaseProblems(root);
  if (reference.length > 0) return { problems: reference, lines };
  const built = await buildLock(root, { allowNoReplay, platform, contractVersion, previous });
  if (!built.lock) return { ...built, lines };
  writeFileSync(join(root, LOCK_FILE), lockText(built.lock));
  if (previous) rmSync(join(root, ANCHOR_FILE));
  return { problems: [], lock: built.lock, lines };
}

/** The platform version a tree (or a commit's tree) states (packages/shared/src/plugins/api-version.ts). */
function platformIn(text) {
  return text?.match(/SCALIUS_PLATFORM_VERSION = "([^"]+)"/)?.[1] ?? null;
}

export function platformOf(root) {
  const file = join(root, "packages/shared/src/plugins/api-version.ts");
  return platformIn(existsSync(file) ? readFileSync(file, "utf8") : null) ?? SCALIUS_PLATFORM_VERSION;
}

/** The contract version a tree states (`PLUGIN_API_VERSION`, packages/shared/src/plugins/api-version.ts). */
export function contractVersionOf(root) {
  const file = join(root, "packages/shared/src/plugins/api-version.ts");
  return (existsSync(file) ? readFileSync(file, "utf8") : "").match(/PLUGIN_API_VERSION = "([^"]+)"/)?.[1] ?? PLUGIN_API_VERSION;
}

const RELEASE_TAG = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

/** Whether release tags must carry a good signature: asked for, or a signing key is configured here. */
function signaturesWanted(root, asked) {
  if (asked !== undefined) return asked;
  try {
    return git(root, ["config", "--get", "user.signingkey"]).trim() !== "";
  } catch {
    return false;
  }
}

/**
 * The release tags this tree trusts, newest version first: annotated tags
 * named `v<semver>` at or past the freeze, reachable from HEAD, whose commit
 * states that very platform version (and, when asked, carry a good signature).
 */
export function trustedReleaseTags(root = DEFAULT_ROOT, { verifySignatures } = {}) {
  let lines = [];
  try {
    lines = git(root, ["for-each-ref", "--merged", "HEAD", "--format=%(refname:short) %(objecttype)", "refs/tags"]).split("\n").filter(Boolean);
  } catch {
    return [];
  }
  const signed = signaturesWanted(root, verifySignatures);
  return lines.map((line) => line.split(" ")).flatMap(([tag, type]) => {
    const version = RELEASE_TAG.exec(tag)?.[1];
    if (type !== "tag" || !version || comparePluginVersions(version, FREEZE) < 0) return [];
    if (platformIn(gitText(root, `${tag}^{commit}`, "packages/shared/src/plugins/api-version.ts")) !== version) return [];
    // The first freeze tag predates signing: it is trusted by its pin (and by every later lock's `previous`), never by a signature.
    if (signed && version !== FREEZE) {
      try {
        git(root, ["verify-tag", tag]);
      } catch {
        return [];
      }
    }
    return [{ tag, version }];
  }).sort((left, right) => comparePluginVersions(right.version, left.version));
}

/** Committed right after a freeze tag: its name, its commit and the lock's digest, so a moved or re-created tag fails everywhere. */
export const ANCHOR_FILE = "contract.anchor.json";

export function readAnchorPin(root = DEFAULT_ROOT) {
  const file = join(root, ANCHOR_FILE);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
}

function gitOk(root, args) {
  try {
    return git(root, args).trim();
  } catch {
    return null;
  }
}

/** A lock's text, parsed, or null (absent or not JSON). */
function parsedLock(text) {
  try {
    return text === null ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * The freeze release a tree is anchored to: the one its lock was written at
 * (a freeze release), else the one its pin names, else the one in force for
 * the version it states, else the first.
 */
export function anchorRelease(root = DEFAULT_ROOT) {
  const lock = parsedLock(existsSync(join(root, LOCK_FILE)) ? readFileSync(join(root, LOCK_FILE), "utf8") : null);
  if (lock && FREEZES.includes(lock.platform)) return lock.platform;
  const pinned = readAnchorPin(root)?.tag?.replace(/^v/, "");
  if (pinned && FREEZES.includes(pinned)) return pinned;
  return freezeAt(platformOf(root)) ?? FREEZE;
}

/**
 * What git says of a freeze tag: annotated, made on a commit that states its
 * release and carries a lock written at that release. `text` is that lock.
 * Its signature and its link to the freeze before it are freezeChainProblems'.
 */
function freezeTagProblems(root, release, commit) {
  const tag = freezeTag(release);
  const problems = [];
  if (gitOk(root, ["cat-file", "-t", `refs/tags/${tag}`]) !== "tag") problems.push(`${tag} is not an annotated tag.`);
  if (platformIn(gitText(root, commit, "packages/shared/src/plugins/api-version.ts")) !== release) problems.push(`${tag}'s commit does not state ${release}.`);
  const text = gitText(root, commit, LOCK_FILE);
  if (text === null) problems.push(`${tag}'s commit carries no ${LOCK_FILE}.`);
  else if (parsedLock(text)?.platform !== release) problems.push(`${tag}'s commit carries a lock not written at ${release}.`);
  return { text, problems };
}

/**
 * The key that signed a tag, as `git verify-tag` checks it on this machine
 * (`gpg:<fingerprint>` or `ssh:<SHA256 fingerprint>`), or null when the tag
 * carries no signature this machine verifies (none, a bad one, or a key this
 * machine's keyring or allowed signers file does not hold).
 */
export function tagSigner(root, tag) {
  const result = spawnSync("git", ["verify-tag", "--raw", tag], { cwd: root, encoding: "utf8" });
  if (result.status !== 0) return null;
  const said = `${result.stdout}\n${result.stderr}`;
  const gpg = /\[GNUPG:\] VALIDSIG ([0-9A-F]{16,})/.exec(said)?.[1];
  if (gpg) return `gpg:${gpg}`;
  const ssh = /key (SHA256:[A-Za-z0-9+/=]+)/.exec(said)?.[1];
  return ssh ? `ssh:${ssh}` : null;
}

const samePin = (left, right) => !!left && !!right && left.tag === right.tag && left.commit === right.commit && left.lockSha256 === right.lockSha256
  && (left.signer ?? null) === (right.signer ?? null) && Object.keys(left).length === Object.keys(right).length;

/** The freeze releases a commit's own lock.ts lists (CONTRACT_FREEZE_RELEASES), read from git. */
function listedAt(root, ref) {
  const list = gitText(root, ref, "packages/shared/src/contract/lock.ts")?.match(/CONTRACT_FREEZE_RELEASES[^=]*=\s*\[([^\]]*)\]/)?.[1] ?? "";
  return [...list.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
}

/** What to configure where no signature of a freeze tag verifies (the message names the key when a pin does). */
const verifierHint = (signer) => `configure the owner's public key${signer ? ` (${signer})` : ""} on this machine before judging: for SSH, git config gpg.ssh.allowedSignersFile <file> with a line "<email> <public key>"; for GPG, gpg --import <public key>; audit/OPERATIONAL_RUNBOOK.md, "Re-freeze"`;

/**
 * A freeze tag and the chain behind it, as every judge checks it when the tag
 * anchors (cheap facts, back to the first freeze): the first freeze's lock
 * replaces nothing; every later one is listed (by this judge, or by the tag's
 * own lock.ts), its tag is signed by a key this machine verifies, and by the
 * key the replaced anchor's pin names once one does (`expectedSigner`: the
 * key a pin of this very tag names), and linkFacts holds at its commit. The
 * link's rules judgement (every change since the replaced lock) is
 * refreezeLinkProblems', run from the replaced freeze's own archived script
 * (chainJudgements).
 */
async function freezeChainProblems(root, release, commit, { depth = 0, expectedSigner = null } = {}) {
  const tag = freezeTag(release);
  if (depth > FREEZES.length + 8) return [`${tag}: the freeze chain does not end at ${freezeTag(FREEZE)}.`];
  const { text, problems } = freezeTagProblems(root, release, commit);
  if (problems.length > 0) return problems;
  const lock = parsedLock(text);
  if (release === FREEZE) return lock.previous === undefined ? [] : [`${tag}'s lock names an anchor it replaces, but ${FREEZE} is the first freeze.`];
  if (!FREEZES.includes(release) && !listedAt(root, commit).includes(release)) return [`${tag} is not a freeze release (CONTRACT_FREEZE_RELEASES, here or at the tag).`];
  if (lock.previous === undefined) return [`${tag}'s lock records no anchor it replaces: every freeze after ${FREEZE} is a re-freeze, written over the anchored lock (node scripts/contract-lock.mjs --write).`];
  const signer = tagSigner(root, tag);
  if (signer === null) problems.push(`${tag} carries no signature this machine verifies: every freeze after ${FREEZE} is a tag the owner signs; ${verifierHint(expectedSigner ?? lock.previous.signer ?? null)}.`);
  else if (lock.previous.signer !== undefined && signer !== lock.previous.signer) problems.push(`${tag} is signed by ${signer}, and the freeze it replaces (${lock.previous.tag}) names the owner's key ${lock.previous.signer}.`);
  problems.push(...(await linkFacts(root, commit, lock, { depth })).map((problem) => `${tag}: ${problem}`));
  return problems;
}

/**
 * The facts of a re-freeze's commit `ref` (HEAD before its tag, the tag's
 * commit after), cheap to check: the lock it replaces is its parent's, written
 * at an earlier freeze; `previous` names that freeze's tag, which is
 * reachable, carries exactly that lock, and holds its own chain
 * (freezeChainProblems); the parent pins it exactly as `previous` says, with
 * the pin as it was first added after that tag (a pin never changes, so its
 * `signer` cannot be swapped for another key), and that `signer` is the key
 * that really signed the tag (the first freeze is unsigned and its pin names
 * none); and the commit removes the pin.
 */
async function linkFacts(root, ref, lock, { depth = 0 } = {}) {
  const pin = lock.previous;
  const before = parsedLock(gitText(root, `${ref}^1`, LOCK_FILE));
  const listed = new Set([...FREEZES, ...listedAt(root, ref)]);
  if (!listed.has(lock.platform)) return [`${lock.platform} is not a freeze release (CONTRACT_FREEZE_RELEASES, here or at this commit).`];
  if (!before || !listed.has(before.platform) || comparePluginVersions(before.platform, lock.platform) >= 0) {
    return ["The lock this commit replaces (its first parent's) was not written at an earlier freeze release."];
  }
  const tag = freezeTag(before.platform);
  if (pin?.tag !== tag || typeof pin.commit !== "string" || typeof pin.lockSha256 !== "string") return [`${LOCK_FILE}'s previous does not name ${tag}, the anchor of the lock it replaces.`];
  const commit = gitOk(root, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`]) || null;
  if (commit === null || gitOk(root, ["merge-base", "--is-ancestor", commit, ref]) === null) return [`${tag}, the anchor this re-freeze replaces, is not reachable from it: fetch tags and full history (git fetch --tags --unshallow).`];
  const problems = await freezeChainProblems(root, before.platform, commit, { depth: depth + 1, expectedSigner: pin.signer ?? null });
  const text = gitText(root, commit, LOCK_FILE);
  if (pin.commit !== commit) problems.push(`${tag} is not the tag ${LOCK_FILE}'s previous names (at ${pin.commit.slice(0, 12)}): it was moved or made again.`);
  if (text !== null && await sha256Hex(text) !== pin.lockSha256) problems.push(`The lock ${tag} carries is not the one ${LOCK_FILE}'s previous names.`);
  if (gitText(root, `${ref}^1`, LOCK_FILE) !== text) problems.push(`The lock this commit replaces is not the one ${tag} carries, byte for byte.`);
  const parentPin = gitText(root, `${ref}^1`, ANCHOR_FILE);
  if (!samePin(parsedLock(parentPin), pin)) problems.push(`The anchor this re-freeze replaces was not pinned as ${LOCK_FILE}'s previous says: its parent's ${ANCHOR_FILE} pins ${tag} exactly so, and this commit removes it.`);
  const added = gitOk(root, ["log", "--diff-filter=A", "--format=%H", `${ref}^1`, "--", ANCHOR_FILE])?.split("\n").filter(Boolean)[0] ?? null;
  if (!added || gitOk(root, ["merge-base", "--is-ancestor", commit, added]) === null || gitText(root, added, ANCHOR_FILE) !== parentPin) {
    problems.push(`${tag}'s pin in this commit's parent is not the pin as it was added after ${tag}: a pin never changes.`);
  }
  if (before.platform === FREEZE) {
    if (pin.signer !== undefined) problems.push(`${tag} is unsigned (the first freeze): its pin names no signer.`);
  } else {
    const signer = tagSigner(root, tag);
    if (pin.signer === undefined || pin.signer !== signer) problems.push(`${tag} is signed by ${signer ?? "no key this machine verifies"}, and the pin carried forward names ${pin.signer ?? "no signer"}: the next freeze is bound to the key that signed ${tag}.`);
  }
  if (gitText(root, ref, ANCHOR_FILE) !== null) problems.push(`A re-freeze's commit removes the pin of the anchor it replaces (${ANCHOR_FILE}).`);
  return problems;
}

/**
 * A re-freeze's commit `ref` in full: linkFacts, and every change since the
 * replaced lock passing the rules at `ref` (refreezeProblems), a replay
 * bundle built against its release frozen, and its lock exactly what `ref`
 * writes. The judge runs it from the replaced freeze's archived script
 * (`link`, chainJudgements), so a re-freeze cannot weaken the check that
 * admits it; `--write` and `--freeze-commit` also run it in this script.
 */
async function refreezeLinkProblems(root, ref, lock, { lines = null } = {}) {
  const problems = await linkFacts(root, ref, lock);
  if (problems.length > 0) return problems;
  const before = parsedLock(gitText(root, `${ref}^1`, LOCK_FILE));
  const tag = freezeTag(before.platform);
  const commit = gitOk(root, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`]);
  lines?.push(rulesChangedLine(root, { tag, commit }, ref));
  problems.push(...await refreezeProblems(root, ref, before, { tag, commit }, { contractVersion: lock.contractVersion }));
  if (!replayFrozenAtRef(root, ref, lock.platform)) problems.push(`No replay bundle built against ${lock.platform} or later is frozen: a re-freeze freezes one (the runbook's Re-freeze, step 2).`);
  const written = await lockAt(root, ref, lock.previous);
  if (!written || canonicalJson(written) !== canonicalJson(lock)) problems.push(`${LOCK_FILE} is not the lock this commit writes (node scripts/contract-lock.mjs --write): a re-freeze's lock records its tree as it is.`);
  return problems;
}

/**
 * Runs the lock script archived at `commit` (its scripts and packages/shared/src, as `git archive` holds them)
 * against this tree, in a clean environment, and takes its verdict from the file it writes after deciding.
 */
function runArchived(root, commit, args, label) {
  // The real path (a temporary folder behind a symlink would not run as the main module).
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "scalius-contract-anchor-")));
  try {
    const archive = execFileSync("git", ["archive", commit, "scripts", "packages/shared/src"], { cwd: root, maxBuffer: 512 * 1024 * 1024 });
    const untar = spawnSync("tar", ["-x", "-C", dir], { input: archive });
    if (untar.status !== 0) return { lines: [], problems: [`Could not check out ${label}'s judge.`] };
    const verdictFile = join(dir, "verdict.json");
    // A clean environment: the archived judge reads nothing this shell set but where its tools, home (git and gpg config) and temporary folder are.
    const env = Object.fromEntries(["PATH", "HOME", "TMPDIR"].flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])));
    const result = spawnSync(process.execPath, [join(dir, "scripts/contract-lock.mjs"), ...args, "--root", root, "--verdict", verdictFile], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env });
    const lines = result.stdout.split("\n").filter(Boolean);
    // The verdict is the file the judge writes after it decides, never the exit code or the output alone.
    const verdict = existsSync(verdictFile) ? parsedJson(readFileSync(verdictFile, "utf8")) : null;
    if (!verdict || typeof verdict.ok !== "boolean" || !Array.isArray(verdict.problems)) return { lines, problems: [`${label}'s judge gave no verdict: ${result.stderr.trim() || `exit ${result.status}`}`] };
    return { lines, problems: verdict.ok && verdict.problems.length === 0 && result.status === 0 ? [] : verdict.problems.length > 0 ? verdict.problems : [`${label}'s judge refused (exit ${result.status}).`] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Each link of the chain that ends at `release` (its commit `commit`: a freeze tag's, or the re-freeze commit
 * before its tag), back to the first freeze, judged by the script of the freeze it replaces, archived from that
 * freeze's tag: a re-freeze cannot weaken the check that admits it. The first re-freeze replaces the first freeze,
 * whose script knows no re-freeze: its link is judged by its own commit's script, which the owner reviews and
 * signs (the "rules changed" line names it). What runs these is this tree's dispatcher (judgeWithAnchor): the
 * residual the threat model names.
 */
function chainJudgements(root, release, commit, lines) {
  const problems = [];
  let link = { release, commit };
  for (let step = 0; link.release !== FREEZE && step <= FREEZES.length + 8; step += 1) {
    const previous = parsedLock(gitText(root, link.commit, LOCK_FILE))?.previous;
    const before = previous?.tag?.replace(/^v/, "");
    const beforeCommit = before ? gitOk(root, ["rev-parse", "--verify", "--quiet", `refs/tags/${previous.tag}^{commit}`]) : null;
    if (!before || !beforeCommit) {
      problems.push(`${freezeTag(link.release)}: the anchor its lock replaces is not here.`);
      break;
    }
    const judge = before === FREEZE ? link.commit : beforeCommit;
    const label = before === FREEZE ? "its own script, the first re-freeze" : `${previous.tag}'s script`;
    const verdict = runArchived(root, judge, ["link", "--ref", link.commit], label);
    lines.push(`  link    into ${freezeTag(link.release)}, judged by ${label}: ${verdict.problems.length ? "refused" : "holds"}`, ...verdict.lines.filter((line) => line.startsWith("  rules")));
    problems.push(...verdict.problems.map((problem) => `link into ${freezeTag(link.release)} (judged by ${label}): ${problem}`));
    link = { release: before, commit: beforeCommit };
  }
  return problems;
}

/**
 * The anchor at a freeze release: its tag, reachable from HEAD and as
 * freezeTagProblems holds it, and, once `contract.anchor.json` is committed,
 * exactly the tag, commit and lock it names. `expected` says an anchor must
 * exist (the tag is known here, or the pin is committed); `problems` say why
 * the one there is not trusted.
 */
export async function resolveAnchorAt(root, release, { verifySignatures } = {}) {
  const tag = freezeTag(release);
  const pin = readAnchorPin(root);
  const commit = gitOk(root, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`]) || null;
  const reachable = commit !== null && gitOk(root, ["merge-base", "--is-ancestor", commit, "HEAD"]) !== null;
  // A tree from before the freeze (the tag exists elsewhere in history, no pin here) is judged as before.
  const expected = pin !== null || reachable;
  if (!expected) return { anchor: null, expected, problems: [] };
  const problems = [];
  if (pin !== null && pin.tag !== tag) {
    problems.push(`${ANCHOR_FILE} pins ${pin.tag}, and this tree's lock is the ${release} lock: a re-freeze's --write removes the pin of the anchor it replaces, and the new tag's pin is written after tagging (node scripts/contract-lock.mjs anchor).`);
    return { anchor: null, expected, problems };
  }
  if (commit === null) {
    problems.push(`${ANCHOR_FILE} names ${pin.tag}, which is not here: fetch tags and full history (git fetch --tags --unshallow).`);
    return { anchor: null, expected, problems };
  }
  if (!reachable) problems.push(`${tag} is not reachable from HEAD.`);
  const text = gitText(root, commit, LOCK_FILE);
  problems.push(...await freezeChainProblems(root, release, commit, { expectedSigner: pin?.tag === tag ? pin.signer ?? null : null }));
  // The pin may be absent only on the commit the freeze tag points at (between tagging and pinning); after it, a missing pin is refused as a changed one is.
  if (pin === null && commit !== gitOk(root, ["rev-parse", "HEAD"])) problems.push(`${ANCHOR_FILE} is missing: ${tag} is reachable, so the pin committed right after it must be here (restore it with git show <the commit that added it>:${ANCHOR_FILE}; on the commit right after tagging, write it with node scripts/contract-lock.mjs anchor).`);
  if (pin !== null) {
    // The pin is written once per freeze: what the commit that last added it holds, it holds until a re-freeze removes it.
    const added = gitOk(root, ["log", "--diff-filter=A", "--format=%H", "HEAD", "--", ANCHOR_FILE])?.split("\n").filter(Boolean)[0] ?? null;
    if (added && gitText(root, added, ANCHOR_FILE) !== readFileSync(join(root, ANCHOR_FILE), "utf8")) problems.push(`${ANCHOR_FILE} changed since the commit that added it (${added.slice(0, 12)}): the anchor is pinned once, for good.`);
    if (pin.commit !== commit) problems.push(`${tag} is not the tag ${ANCHOR_FILE} pins (${pin.tag} at ${String(pin.commit).slice(0, 12)}): it was moved or made again.`);
    // From the first signed freeze on, the pin names the key that signed the tag; the next freeze must be signed by it.
    if (release !== FREEZE && (pin.signer ?? null) !== tagSigner(root, tag)) problems.push(`${ANCHOR_FILE} names ${pin.signer ?? "no signer"}, and ${tag} is signed by ${tagSigner(root, tag) ?? "no key this machine verifies"}.`);
    if (text !== null && await sha256Hex(text) !== pin.lockSha256) problems.push(`The lock ${tag} carries is not the one ${ANCHOR_FILE} pins.`);
  }
  return { anchor: problems.length === 0 ? { tag, commit, text } : null, expected, problems };
}

/** The anchor of this tree: resolveAnchorAt at anchorRelease. */
export async function resolveAnchor(root = DEFAULT_ROOT, options = {}) {
  return resolveAnchorAt(root, anchorRelease(root), options);
}

/**
 * Writes `contract.anchor.json` from the freeze tag of this tree's lock, right
 * after tagging (the runbook's release steps): the tag must be the trusted
 * freeze tag carrying exactly this tree's lock. The owner commits the file and
 * records its three values in the release notes.
 */
export async function writeAnchorPin(root = DEFAULT_ROOT, { verifySignatures, signer: stated = null } = {}) {
  if (existsSync(join(root, ANCHOR_FILE))) return { problems: [`${ANCHOR_FILE} is already committed: the anchor is pinned once, for good.`] };
  const release = anchorRelease(root);
  const { anchor, problems } = await resolveAnchorAt(root, release, { verifySignatures });
  if (!anchor) return { problems: problems.length ? problems : [`No ${freezeTag(release)} tag reachable from HEAD: tag the freeze commit first.`] };
  if (!existsSync(join(root, LOCK_FILE)) || readFileSync(join(root, LOCK_FILE), "utf8") !== anchor.text) return { problems: [`${LOCK_FILE} here is not the lock ${anchor.tag} carries.`] };
  const signer = release === FREEZE ? null : tagSigner(root, anchor.tag);
  // The first signed freeze binds the owner's key: the owner states it from outside the tree (his own key's
  // fingerprint), and it must be the key that signed the tag; later freezes are bound to their previous pin's key.
  // Never says which key signed the tag: the owner's statement must come from his own records, not from this output.
  if (signer !== null && parsedLock(anchor.text)?.previous?.signer === undefined && stated !== signer) {
    return { problems: [stated
      ? `${anchor.tag} is the first signed freeze, and the key --signer states does not match the key that signed the tag.`
      : `${anchor.tag} is the first signed freeze: pass the owner's key from your own records, --signer ssh:SHA256:<fingerprint> (ssh-keygen -lf <your key>.pub) or --signer gpg:<fingerprint> (gpg --fingerprint); it must be the key that signed the tag.`] };
  }
  const pin = { tag: anchor.tag, commit: anchor.commit, lockSha256: await sha256Hex(anchor.text), ...(signer ? { signer } : {}) };
  writeFileSync(join(root, ANCHOR_FILE), `${JSON.stringify(pin, null, 1)}\n`);
  return { problems: [], pin };
}

/**
 * `--freeze-commit` holds only on the commit that writes the lock: the one
 * that adds it (its first parent has none) at the first freeze, or a
 * re-freeze's, which replaces its parent's lock with one that records the
 * anchor it replaces; and for good never once this tree pins an anchor.
 */
function freezeCommitProblem(root) {
  if (existsSync(join(root, ANCHOR_FILE))) return `--freeze-commit is refused: ${ANCHOR_FILE} pins the anchor, so the freeze commit is behind us.`;
  const now = gitText(root, "HEAD", LOCK_FILE);
  const before = gitText(root, "HEAD^1", LOCK_FILE);
  const previous = parsedLock(now)?.previous;
  const adds = now !== null && before === null && previous === undefined;
  const replaces = now !== null && before !== null && before !== now && previous !== undefined;
  if (!adds && !replaces) return `--freeze-commit holds only on the commit that writes ${LOCK_FILE}: the one that adds it (its first parent has none), or a re-freeze's, which replaces its parent's lock and records the anchor it replaces; this is not that commit.`;
  if (!existsSync(join(root, LOCK_FILE)) || readFileSync(join(root, LOCK_FILE), "utf8") !== now) return `--freeze-commit judges the committed lock: ${LOCK_FILE} here is not the one HEAD carries.`;
  return null;
}

/**
 * The freeze tags reachable from HEAD, newest first: trusted release tags
 * (annotated, at or past the first freeze, their commit stating their version)
 * whose commit carries a lock written at that very version.
 */
export function freezeTagsReached(root = DEFAULT_ROOT, { verifySignatures } = {}) {
  return trustedReleaseTags(root, { verifySignatures }).filter(({ tag, version }) => parsedLock(gitText(root, `${tag}^{commit}`, LOCK_FILE))?.platform === version);
}

/**
 * What the anchor's own judge cannot see, because the tree chose the anchor:
 * a tree that states a freeze release its lock is older than (a re-freeze is
 * pending), and one that carries an older lock than the newest freeze tag
 * reachable from it (a re-freeze undone).
 */
export function anchorChoiceProblems(root = DEFAULT_ROOT, { verifySignatures } = {}) {
  const lock = parsedLock(existsSync(join(root, LOCK_FILE)) ? readFileSync(join(root, LOCK_FILE), "utf8") : null);
  if (!lock) return [];
  const problems = [];
  const platform = platformOf(root);
  const inForce = freezeAt(platform);
  if (inForce && FREEZES.includes(lock.platform) && comparePluginVersions(inForce, lock.platform) > 0) {
    problems.push(`This tree states ${platform}, at the ${inForce} freeze, and carries the ${lock.platform} lock: write the ${inForce} lock (audit/OPERATIONAL_RUNBOOK.md, "Re-freeze").`);
  }
  const newest = freezeTagsReached(root, { verifySignatures })[0];
  if (newest && comparePluginVersions(newest.version, lock.platform) > 0) {
    problems.push(`The contract was re-frozen at ${newest.tag}, reachable from here, and this tree carries the ${lock.platform} lock: restore ${newest.tag}'s (git show ${newest.tag}:${LOCK_FILE}).`);
  }
  return problems;
}

function shallow(root) {
  try {
    return git(root, ["rev-parse", "--is-shallow-repository"]).trim() === "true";
  } catch {
    return false;
  }
}

/** Relative imports of a module (static `import` / `export … from`), and its bare ones. */
function importsOf(text) {
  return [...text.matchAll(/\b(?:import|export)\s[^"';]*?from\s*["']([^"']+)["']/g)].map((match) => match[1]);
}

/**
 * The judge's modules from a git ref (a release tag) or the working tree,
 * written to a temporary folder Node can run: relative imports get their
 * `.ts`, and `typescript` resolves to this checkout's copy.
 */
export async function loadJudge(root, ref) {
  const read = (path) => (ref ? gitText(root, ref, path) : existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : null);
  // The TypeScript the SDK seal parses declarations with: the judged tree's, else this script's checkout's
  // (a release tag's script runs from a folder with no node_modules).
  const found = [root, DEFAULT_ROOT].map((base) => {
    try {
      return createRequire(join(base, "packages/shared/package.json")).resolve("typescript");
    } catch {
      return null;
    }
  }).find(Boolean);
  if (!found) throw new Error("The judge needs TypeScript: run it from a checkout with its dependencies installed.");
  const typescript = pathToFileURL(found).href;
  const dir = mkdtempSync(join(tmpdir(), "scalius-contract-judge-"));
  const queue = [...JUDGE_ENTRIES];
  const seen = new Set();
  try {
    while (queue.length > 0) {
      const path = queue.shift();
      if (seen.has(path)) continue;
      seen.add(path);
      const text = read(path);
      if (text === null) throw new Error(`The judge's module ${path} is not in ${ref ?? "this tree"}.`);
      let rewritten = text;
      for (const specifier of new Set(importsOf(text))) {
        if (specifier === "typescript") {
          rewritten = rewritten.replaceAll(`"typescript"`, JSON.stringify(typescript));
          continue;
        }
        if (!specifier.startsWith(".")) throw new Error(`${path} imports ${specifier}: the judge's modules import only each other and typescript.`);
        const base = posix.normalize(posix.join(posix.dirname(path), specifier));
        const target = [`${base}.ts`, base, `${base}/index.ts`].find((candidate) => read(candidate) !== null);
        if (!target) throw new Error(`${path} imports ${specifier}, which is not in ${ref ?? "this tree"}.`);
        queue.push(target);
        const relative = posix.relative(posix.dirname(path), target);
        rewritten = rewritten.replaceAll(`"${specifier}"`, JSON.stringify(relative.startsWith(".") ? relative : `./${relative}`));
      }
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), rewritten);
    }
    const [comparators, lock] = await Promise.all(JUDGE_ENTRIES.map((path) => import(pathToFileURL(join(dir, path)).href)));
    return { comparators, lock, modules: [...seen].sort() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Every frozen file a tree at `ref` holds (its theme goldens and their reads, its replay bundles frozen at or after the freeze). */
function frozenFilesAt(root, ref) {
  let listed = [];
  try {
    listed = git(root, ["ls-tree", "-r", "--name-only", ref, "--", GOLDENS_DIR]).split("\n").filter(Boolean);
  } catch {
    listed = [];
  }
  const goldens = listed.filter((path) => new RegExp(`^${GOLDENS_DIR}/(?:upgraded/)?v\\d+/[^/]+\\.json$`).test(path));
  const bundles = REPLAY_SETS.flatMap((set) => {
    const text = gitText(root, ref, `${set}/replay.json`);
    return text === null ? [] : (JSON.parse(text).bundles ?? []).filter((bundle) => comparePluginVersions(bundle.builtAgainst, FREEZE) >= 0)
      .flatMap((bundle) => {
        const expectation = `${bundle.id}-${bundle.version}@${bundle.builtAgainst}`;
        let refreezes = [];
        try {
          refreezes = git(root, ["ls-tree", "--name-only", ref, "--", `${set}/expected/`]).split("\n").filter((path) => path.startsWith(`${set}/expected/${expectation}.runtime-`) || path.startsWith(`${set}/expected/${expectation}.added-`));
        } catch {
          refreezes = [];
        }
        return [`${set}/${bundle.file}`, `${set}/expected/${expectation}.json`, ...refreezes, ...(bundle.settings ? [`${set}/${bundle.settings}`] : [])];
      });
  });
  return [...goldens, ...bundles];
}

/** Where a seal test run records what each seal generated (seal.testing.ts writes it when SCALIUS_CONTRACT_RUN is set). */
export function runRecordsDir(root, run) {
  return join(root, "node_modules/.cache/contract-runs", run);
}

/** A seal test that did not run, or sealed a file it did not generate, leaves no matching record of the run. */
async function runProblems(root, run, lines) {
  const problems = [];
  const dir = runRecordsDir(root, run);
  for (const path of SEALS) {
    const record = join(dir, `${(await sha256Hex(path)).slice(0, 16)}.json`);
    if (!existsSync(record)) {
      problems.push(`${path}: no seal test of run ${run} generated it.`);
      continue;
    }
    const generated = JSON.parse(readFileSync(record, "utf8"));
    const committed = existsSync(join(root, path)) ? await sha256Hex(readFileSync(join(root, path), "utf8")) : null;
    if (generated.path !== path || generated.sha256 !== committed) problems.push(`${path}: what the seal test generated in run ${run} is not the committed snapshot.`);
  }
  if (problems.length === 0) lines.push(`  run     every seal test of run ${run} generated its committed snapshot`);
  return problems;
}

/**
 * Judges this tree against its lock (see the header). `lines` say what was
 * judged; `problems` are refusals.
 */
export async function verifyLock(root = DEFAULT_ROOT, { platform = platformOf(root), today = new Date().toISOString().slice(0, 10), run = null, verifySignatures, freezeCommit = false } = {}) {
  const lock = readLock(root);
  const lines = [];
  const problems = [];
  const misused = freezeCommit ? freezeCommitProblem(root) : null;
  if (misused) return { lock, lines, problems: [misused] };
  const release = anchorRelease(root);
  const tag = freezeTag(release);
  const { anchor, expected, problems: anchorProblems } = await resolveAnchorAt(root, release, { verifySignatures });
  const atOrPastFreeze = comparePluginVersions(platform, FREEZE) >= 0;
  // Before the freeze, with no freeze tag and no pin here, nothing is locked yet.
  if (!expected && !atOrPastFreeze && !lock) {
    lines.push(`No ${LOCK_FILE}: ${platform} is before the ${FREEZE} freeze; every seal follows its ledger as before.`);
    if (run !== null) problems.push(...await runProblems(root, run, lines));
    return { lock, lines, problems };
  }
  // Once the freeze is known here (its tag, its pin, or a version at or past it), the lock is required whatever version the tree claims.
  if (shallow(root)) {
    problems.push("This is a shallow clone: the anchor tag and the locked snapshots need full history (git fetch --tags --unshallow).");
    return { lock, lines, problems };
  }
  if (expected && comparePluginVersions(platform, release) < 0) problems.push(`This tree states ${platform}, below the freeze ${release} its history holds: a version never goes back.`);
  problems.push(...anchorProblems, ...anchorChoiceProblems(root, { verifySignatures }));
  if (!lock) {
    problems.push(`The contract is locked at ${release} and ${LOCK_FILE} is missing${anchor ? ` (${anchor.tag} carries it)` : ""}.`);
    return { lock, lines, problems };
  }
  const locked = `Locked at ${lock.platform}, contract ${lock.contractVersion}${lock.previous ? `, re-frozen from ${lock.previous.tag}` : ""}.`;
  if (anchor) {
    lines.push(`${locked} Anchored to ${anchor.tag}; judged by ${anchor.tag}'s rules.`);
    if (readFileSync(join(root, LOCK_FILE), "utf8") !== anchor.text) problems.push(`${LOCK_FILE} is not the lock ${anchor.tag} carries, byte for byte.`);
  } else if (!expected && freezeCommit && platform === release && lock.platform === release) {
    // The one lock trusted with no tag behind it: on the commit that writes it, when the release command says so.
    if (lock.previous === undefined) {
      if (release !== FREEZE) problems.push(`A lock past the first freeze (${FREEZE}) replaces an anchored one and records it (previous): write it with node scripts/contract-lock.mjs --write over the anchored lock.`);
      lines.push(`${locked} Not yet anchored: this commit adds the lock and ${tag} does not exist yet, so judged by this tree's own lock and rules (tag this commit as an annotated, signed ${tag}).`);
    } else {
      lines.push(`${locked} Not yet anchored: this commit replaces ${lock.previous.tag}'s lock and ${tag} does not exist yet, so judged by this tree's own lock and rules, and every change since ${lock.previous.tag}'s lock by them too (tag this commit as an annotated, signed ${tag}).`);
      problems.push(...await refreezeLinkProblems(root, gitOk(root, ["rev-parse", "HEAD"]), lock, { lines }));
    }
  } else {
    if (!expected) {
      problems.push(`No ${tag} tag is here to anchor the lock: ${lock.previous
        ? `this tree carries the ${release} lock, re-frozen from ${lock.previous.tag}, which only ${tag}, signed by the owner, anchors (until then only the commit that writes it is judged, with --freeze-commit)`
        : "fetch tags and full history (git fetch --tags --unshallow)"}.`);
    }
    return { lock, lines, problems };
  }
  let judge;
  try {
    judge = await loadJudge(root, anchor ? anchor.commit : null);
  } catch (error) {
    problems.push(String(error?.message ?? error));
    return { lock, lines, problems };
  }
  const advisory = (id) => {
    const file = join(root, CONTRACT_ADVISORIES_DIR, `${id}.md`);
    return /^[\w-]+$/.test(id) && existsSync(file) ? readFileSync(file, "utf8") : null;
  };
  const sealed = new Map(CONTRACT_SEALS.map((seal) => [seal.path, seal]));
  for (const path of SEALS) if (!(path in lock.seals)) problems.push(`${path}: a seal not in the lock (a seal joins only with the next lock, for a new contract version).`);
  for (const [path, locked] of Object.entries(lock.seals)) {
    const seal = sealed.get(path);
    if (!seal) {
      problems.push(`${path}: locked, but no longer a seal (contract/seals.ts).`);
      continue;
    }
    if (!existsSync(join(root, path))) {
      problems.push(`${path}: a sealed snapshot is missing.`);
      continue;
    }
    const current = readFileSync(join(root, path), "utf8");
    if (await sha256Hex(current) === locked.sha256) {
      lines.push(`  seal    ${path}: unchanged`);
      continue;
    }
    const compare = judge.comparators.CONTRACT_COMPARATORS[path];
    if (!compare) {
      problems.push(`${path}: the locked judge has no rule for it.`);
      continue;
    }
    const open = await judge.lock.contractOpenBreaks({
      snapshot: seal.snapshot, path, ledgerPath: seal.ledger, committed: current, current,
      breakingChanges: compare, ledger: readLedger(root, seal.ledger) ?? [], lock,
      lockedText: async (blob) => blobText(root, blob),
      supportedVersions: SUPPORTED_PLUGIN_API_VERSIONS, advisory, today,
    });
    if (open.length === 0) lines.push(`  seal    ${path}: moved since the lock; every change is covered by a ledger entry`);
    for (const entry of open) problems.push(`${path}: ${entry.change}${entry.refused ? ` (${entry.refused})` : " (no entry accepts it)"}`);
  }
  // Frozen: every file the lock names, and every frozen file the anchor's tree holds (the set grows release by release).
  const present = new Map();
  for (const path of frozenFiles(root)) present.set(await lockKey(path), path);
  let frozenChanged = 0;
  for (const [key, locked] of Object.entries(lock.frozen)) {
    const path = present.get(key) ?? (key.includes("#") ? null : key);
    if (path === null || !existsSync(join(root, path))) {
      if (key.startsWith("internal/") || key.startsWith("tests/")) lines.push(`  frozen  ${key}: not in this copy`);
      else problems.push(`${key}: a frozen file was removed.`);
      continue;
    }
    if (await sha256Hex(readFileSync(join(root, path))) !== locked.sha256) {
      frozenChanged += 1;
      problems.push(`${key}: a frozen file changed.`);
    }
  }
  // The set grows release by release: what the anchor holds, and what each later release tag froze (a theme golden, a bundle, a replay re-freeze).
  const later = trustedReleaseTags(root, { verifySignatures }).filter(({ tag }) => tag !== anchor?.tag).map(({ tag }) => ({ tag, commit: `${tag}^{commit}` }));
  // A re-freeze's commit, not yet anchored, still holds what every release tag before it froze.
  const releases = anchor ? [{ tag: anchor.tag, commit: anchor.commit }, ...later] : lock.previous ? later : [];
  const judged = new Set();
  for (const release of releases) {
    for (const path of frozenFilesAt(root, release.commit)) {
      if (judged.has(path)) continue;
      judged.add(path);
      if (!existsSync(join(root, path))) {
        if (!path.startsWith("internal/")) problems.push(`${path}: a file frozen at ${release.tag} was removed.`);
        continue;
      }
      const blob = git(root, ["rev-parse", `${release.commit}:${path}`]).trim();
      if (git(root, ["hash-object", "--", path]).trim() !== blob) {
        frozenChanged += 1;
        problems.push(`${path}: a file frozen at ${release.tag} changed.`);
      }
    }
  }
  lines.push(`  frozen  ${Object.keys(lock.frozen).length} files in the lock${anchor ? `, ${judged.size} frozen at ${releases.map(({ tag }) => tag).join(", ")}` : ""}${frozenChanged ? `, ${frozenChanged} changed` : ", none changed"}`);
  for (const [path, atLock] of Object.entries(lock.ledgers)) {
    const entries = readLedger(root, path);
    if (!entries) {
      problems.push(`${path}: a locked ledger is missing.`);
      continue;
    }
    if (await ledgerDigest(entries.slice(0, atLock.entries)) !== atLock.sha256) problems.push(`${path}: the ${atLock.entries} entries recorded at the lock changed.`);
    const since = entries.slice(atLock.entries);
    const byType = Object.entries(since.reduce((counts, entry) => ({ ...counts, [entry.type ?? "untyped"]: (counts[entry.type ?? "untyped"] ?? 0) + 1 }), {}));
    lines.push(`  ledger  ${path}: ${since.length} entries since the lock${byType.length ? ` (${byType.map(([type, count]) => `${count} ${type}`).join(", ")})` : ""}`);
  }
  if (run !== null) problems.push(...await runProblems(root, run, lines));
  else lines.push("  run     no --run: not checked that every seal test generated its committed snapshot");
  return { lock, lines, problems };
}

/**
 * The release and CI judge: the anchor tag's own script, seal registry,
 * frozen list and rules, run from a temporary checkout of the tag against
 * `root`. Without an anchor, this tree's verify (which refuses past the
 * freeze, and says "not yet anchored" on the freeze commit).
 */
export async function judgeWithAnchor(root = DEFAULT_ROOT, { run = null, verifySignatures, freezeCommit = false } = {}) {
  const misused = freezeCommit ? freezeCommitProblem(root) : null;
  if (misused) return { lock: readLock(root), lines: [], problems: [misused], anchored: false, code: 1 };
  const { anchor } = shallow(root) ? { anchor: null } : await resolveAnchor(root, { verifySignatures });
  if (!anchor) {
    // No trusted freeze tag: this tree's verify refuses (only the commit that writes the lock may claim --freeze-commit).
    const verdict = await verifyLock(root, { run, verifySignatures, freezeCommit });
    const lock = verdict.lock;
    // A re-freeze's commit before its tag: its link is judged by the replaced freeze's archived script too.
    if (freezeCommit && lock?.previous !== undefined && verdict.problems.length === 0) {
      verdict.problems.push(...chainJudgements(root, lock.platform, gitOk(root, ["rev-parse", "HEAD"]), verdict.lines));
    }
    return { ...verdict, anchored: false, code: verdict.problems.length === 0 ? 0 : 1 };
  }
  // The tree chose this anchor (its lock's freeze tag): what that choice hides, the tag's judge may not know to ask.
  const chosen = anchorChoiceProblems(root, { verifySignatures });
  const verdict = runArchived(root, anchor.commit, ["verify", ...(run ? ["--run", run] : []), ...(signaturesWanted(root, verifySignatures) ? ["--verify-signatures"] : [])], anchor.tag);
  const lines = [`Judged by ${anchor.tag}'s own script and rules, checked out from the tag.`, ...verdict.lines];
  const release = anchor.tag.replace(/^v/, "");
  const links = release === FREEZE ? [] : chainJudgements(root, release, anchor.commit, lines);
  const problems = [...new Set([...verdict.problems, ...chosen, ...links])];
  return { lock: readLock(root), lines, problems, anchored: true, code: problems.length === 0 ? 0 : 1 };
}

/** The security and wording entries added to the ledgers since the newest trusted release tag: each is named in the release notes. */
export function securityEntriesSince(root = DEFAULT_ROOT) {
  const tag = trustedReleaseTags(root)[0]?.tag ?? null;
  return LEDGERS.flatMap((path) => {
    const before = new Set((JSON.parse((tag && gitText(root, `${tag}^{commit}`, path)) || "[]")).map((entry) => JSON.stringify(entry)));
    return (readLedger(root, path) ?? []).filter((entry) => (entry.type === "security" || entry.type === "wording") && !before.has(JSON.stringify(entry)));
  });
}

/** Release notes stand only when they name the advisory of each security entry and the error code of each reworded meaning since the last release. */
export function notesProblems(notes, entries) {
  const security = [...new Set(entries.filter((entry) => entry.type !== "wording").map((entry) => entry.advisory?.id ?? "(no advisory)"))]
    .filter((id) => !notes.includes(id))
    .map((id) => `The release notes do not name ${id}, a security change to the contract since the last release (${CONTRACT_ADVISORIES_DIR}/${id}.md).`);
  const wording = [...new Set(entries.filter((entry) => entry.type === "wording").map((entry) => entry.change.match(/^errors\.([a-z0-9_]+):/)?.[1] ?? entry.change))]
    .filter((code) => !notes.includes(code))
    .map((code) => `The release notes do not name ${code}, whose meaning was reworded since the last release.`);
  return [...security, ...wording];
}

function flag(args, name) {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] ?? "" : null;
}

async function main(args) {
  const root = resolve(flag(args, "--root") ?? DEFAULT_ROOT);
  if (args.includes("classify")) {
    let refused = 0;
    for (const result of classifyLedgers(root)) {
      console.log(`${result.path}: ${result.entries} entries; typed now ${result.growth} growth, ${result["pre-lock"]} pre-lock; ${result.already} already typed.`);
      for (const entry of result.refused) console.error(`  untyped after the lock (type it by hand: security with its advisory, or wording for a reworded error meaning): ${entry.snapshot} ${entry.change}`);
      refused += result.refused.length;
    }
    return refused === 0 ? 0 : 1;
  }
  if (args.includes("--write")) {
    // The judged tree's versions, not this script's checkout's (`--root`).
    const { problems, lock, lines = [] } = await writeLock(root, { allowNoReplay: args.includes("--allow-no-replay"), platform: platformOf(root), contractVersion: contractVersionOf(root), verifySignatures: args.includes("--verify-signatures") ? true : undefined });
    for (const line of lines) console.log(line);
    for (const problem of problems) console.error(problem);
    if (!lock) return 1;
    console.log(`Wrote ${LOCK_FILE} at ${lock.platform} (contract ${lock.contractVersion}): ${Object.keys(lock.seals).length} seals, ${Object.keys(lock.frozen).length} frozen files, ${Object.values(lock.ledgers).reduce((sum, value) => sum + value.entries, 0)} ledger entries in ${Object.keys(lock.ledgers).length} ledgers.`);
    if (lock.previous) console.log(`Re-froze over ${lock.previous.tag} (commit ${lock.previous.commit}, lock sha256 ${lock.previous.lockSha256}) and removed ${ANCHOR_FILE}: commit both, judge that commit with judge --freeze-commit, and have the owner tag it ${freezeTag(lock.platform)}, signed.`);
    return 0;
  }
  const run = flag(args, "--run");
  const verifySignatures = args.includes("--verify-signatures") ? true : undefined;
  if (args.includes("link")) {
    // The link into a re-freeze's commit, judged by this script (the replaced freeze's, archived, when the dispatcher runs it).
    // The commit the ref names (a tag names its tag object; the link is its commit's).
    const ref = gitOk(root, ["rev-parse", "--verify", "--quiet", `${flag(args, "--ref") ?? "HEAD"}^{commit}`]) ?? "HEAD";
    const lock = parsedLock(gitText(root, ref, LOCK_FILE));
    const lines = [];
    const problems = lock?.previous === undefined ? [`${ref} carries no re-freeze's lock.`] : await refreezeLinkProblems(root, ref, lock, { lines });
    // Once the re-freeze is tagged, its tag is signed by the key the replaced anchor's pin names (from the first signed freeze on).
    const tag = lock ? freezeTag(lock.platform) : null;
    if (lock?.previous && gitOk(root, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`]) === gitOk(root, ["rev-parse", ref])) {
      const signer = tagSigner(root, tag);
      if (signer === null) problems.push(`${tag} carries no signature this machine verifies; ${verifierHint(lock.previous.signer ?? null)}.`);
      else if (lock.previous.signer !== undefined && signer !== lock.previous.signer) problems.push(`${tag} is signed by ${signer}, and the freeze it replaces (${lock.previous.tag}) names the owner's key ${lock.previous.signer}.`);
    }
    for (const line of lines) console.log(line);
    for (const problem of problems) console.error(`refused: ${problem}`);
    const verdictFile = flag(args, "--verdict");
    if (verdictFile) writeFileSync(verdictFile, JSON.stringify({ ok: problems.length === 0, lines, problems }));
    return problems.length === 0 ? 0 : 1;
  }
  if (args.includes("anchor")) {
    const { problems, pin } = await writeAnchorPin(root, { verifySignatures, signer: flag(args, "--signer") });
    for (const problem of problems) console.error(`refused: ${problem}`);
    if (!pin) return 1;
    console.log(`Wrote ${ANCHOR_FILE}: tag ${pin.tag}, commit ${pin.commit}, lock sha256 ${pin.lockSha256}${pin.signer ? `, signer ${pin.signer}` : ""}. Commit it, and put these ${pin.signer ? "four" : "three"} values in the release notes.`);
    return 0;
  }
  if (args.includes("judge") || args.includes("verify") || args.includes("status")) {
    const { lines, problems } = args.includes("judge")
      ? await judgeWithAnchor(root, { run, verifySignatures, freezeCommit: args.includes("--freeze-commit") })
      : await verifyLock(root, { run, verifySignatures, freezeCommit: args.includes("--freeze-commit") });
    // A release (a tree at or past the freeze, or with the lock) is judged with the reference check able to run
    // (referenceReleaseProblems); before the freeze, ordinary CI keeps that check's loud skip.
    const release = existsSync(join(root, LOCK_FILE)) || comparePluginVersions(platformOf(root), FREEZE) >= 0;
    if (args.includes("judge") && release) problems.push(...referenceReleaseProblems(root));
    for (const line of lines) console.log(line);
    for (const problem of problems) console.error(`refused: ${problem}`);
    // Written after deciding: the judge that started this one reads its verdict here.
    const verdictFile = flag(args, "--verdict");
    if (verdictFile) writeFileSync(verdictFile, JSON.stringify({ ok: problems.length === 0, lines, problems }));
    return problems.length === 0 ? 0 : 1;
  }
  if (args.includes("notes")) {
    const file = args[args.indexOf("notes") + 1];
    if (!file || !existsSync(file)) {
      console.error("Usage: node scripts/contract-lock.mjs notes <release notes file>");
      return 2;
    }
    const entries = securityEntriesSince(root);
    const problems = notesProblems(readFileSync(file, "utf8"), entries);
    for (const problem of problems) console.error(problem);
    if (problems.length === 0) console.log(`The release notes name every advisory since the last release tag (${entries.length} security entries).`);
    return problems.length === 0 ? 0 : 1;
  }
  console.error("Usage: node scripts/contract-lock.mjs classify | --write [--allow-no-replay] [--verify-signatures] | anchor | judge [--run <id>] [--freeze-commit] | verify [--run <id>] [--verify-signatures] [--freeze-commit] | notes <file>   [--root <dir>]");
  return 2;
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2));
}
