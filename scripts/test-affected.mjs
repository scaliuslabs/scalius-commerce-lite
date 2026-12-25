#!/usr/bin/env node
/**
 * `pnpm test:affected`: only the tests a change can break.
 *
 *   pnpm test:affected                     run them
 *   pnpm test:affected --list              print the selection, run nothing
 *   pnpm test:affected --plan              print {all, selected, total, broad} as JSON, run nothing
 *   pnpm test:affected --commit <ref>      the tests one commit's change reaches, as if
 *                                          the records were taken at its parent (--list)
 *   pnpm test:affected -- --reporter=dot   extra vitest arguments after --
 *
 * Every test run records, per test file, what the file depended on: the modules it
 * loaded (Vitest's `experimental.recordDependencies`, vitest.config.ts), and what it
 * read with fs, the npm packages it loaded and what the processes it spawned read
 * (scripts/test-read-recorder.mjs, through scripts/vitest-setup.mjs). Each record
 * carries the commit its run started from and the paths that differed from it then.
 * A test runs when, between its record's tree and the working tree now:
 *
 * - a path it read, stat-ed or loaded changed, was added or was deleted (a
 *   directory: came to exist or ceased to);
 * - a file was added or deleted under a directory it listed;
 * - a package it loaded was replaced in the lockfile;
 * - anything changed under a tree it depends on whole (a git child but ls-files
 *   reads its cwd's);
 * - a gitignored path it read or loaded (a build output, a generated build id) was
 *   modified after its record, or is gone: git cannot see that content change, and
 *   while the file stands the test reads what it read (CI builds first, which
 *   rewrites it);
 * - a module of its project's global setup changed;
 * - it failed when it was recorded;
 * - a `package.json` field that steers resolution (name, type, exports, imports,
 *   main, module, browser) or a tsconfig changed in a directory above a path it
 *   loaded: Vite resolves and transforms in the main process, which no record sees;
 * - a file was added or deleted where an `import.meta.glob` it loaded looks: the
 *   glob's matches are fixed when the module is transformed.
 *
 * Everything runs when the runner, its config or the test toolchain (Vitest, Vite
 * and their dependencies, by the lockfile) changed, or the lockfile cannot be read.
 * A test file without a record (new, or recorded before this format) runs. Without
 * records at all (a fresh checkout, a different Vitest record version), everything
 * runs: `pnpm test` once writes them. A worktree without its own records uses the
 * main checkout's: a record names its commit, so it holds in any checkout.
 *
 * The selection runs through `scripts/test-runner.mjs`, so the serial files keep
 * their own pass. Suites under their own Vitest config (`tests/invariants/`) are not
 * collected here: CI runs the ones a rule cites through `node rules/cli.mjs impact`
 * and `test`, and every cited one in `verify`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { environmentPackages, packageChanges, toolchainPackages } from "./lockfile-impact.mjs";
import { RECORD_DIR } from "./test-read-recorder.mjs";

const root = resolve(import.meta.dirname, "..");

/** Changes that invalidate every record: the runner and its config (with what the config imports). */
export const RUN_EVERYTHING = [/^vitest\.config\.ts$/, /^scripts\/test-(passes|reuse|runner)\.mjs$/];

/** The `package.json` fields that decide how Vite and Node resolve a package's modules. */
const RESOLUTION_FIELDS = ["name", "type", "exports", "imports", "main", "module", "browser"];
/** Vitest's dependency-record formats this reader understands (5.0 wrote 1, 5.1 writes 2). */
const RECORDS_VERSIONS = new Set([1, 2]);
const TEST_FILE = /\.test\.(?:c|m)?[jt]sx?$/;

/**
 * A selection above this share of the suite is "broad": one CI runner cannot
 * finish it in time, so CI runs the sharded full suite instead (`--plan`).
 */
export const BROAD_SHARE = 0.25;

/** Whether a selection is broad: everything, or more than BROAD_SHARE of the test files. */
export function isBroad({ all, selected }, total) {
  return all || (total > 0 && selected > total * BROAD_SHARE);
}

function git(args, cwd = root) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return result.status === 0 ? result.stdout : undefined;
}

/** `a/b/c.ts` to ["", "a", "a/b", "a/b/c.ts"]: the path and every directory above it, the root as "". */
function withAncestors(path) {
  const out = [""];
  let index = path.indexOf("/");
  while (index >= 0) {
    out.push(path.slice(0, index));
    index = path.indexOf("/", index + 1);
  }
  if (path) out.push(path);
  return out;
}

/** The record files of a checkout, newest first. */
function recordPaths(checkout) {
  const directory = join(checkout, "node_modules/.vite/vitest");
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .map((name) => join(directory, name, "dependencies.json"))
    .filter((path) => existsSync(path))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
}

/**
 * The per-file records of Vitest's dependency files: `files` maps a test file to its
 * entries (paths and RECORD_DIR markers), `globalSetup` a project to its setup modules.
 * The first source that records a file wins.
 */
export function loadRecords(sources) {
  const files = new Map();
  const globalSetup = new Map();
  const projectOf = new Map();
  for (const source of sources) {
    const { version, projects } = typeof source === "string" ? JSON.parse(readFileSync(source, "utf8")) : source;
    if (!RECORDS_VERSIONS.has(version)) {
      throw new Error(`Vitest dependency records are version ${version}; scripts/test-affected.mjs reads versions ${[...RECORDS_VERSIONS].join(" and ")}. Update the reader for this Vitest.`);
    }
    // Version 1: a file maps to its module indices, the project's setup to `globalSetup`.
    // Version 2: a file maps to `{ at, deps }`, as do the project's `config` and its `globalSetup`.
    const indicesOf = (entry) => (Array.isArray(entry) ? entry : entry?.deps ?? []);
    for (const [name, project] of Object.entries(projects ?? {})) {
      const modules = project.modules ?? [];
      const setup = [...(version === 1 ? [] : indicesOf(project.config)), ...indicesOf(project.globalSetup)];
      if (!globalSetup.has(name)) globalSetup.set(name, setup.map((index) => modules[index]));
      for (const [file, entry] of Object.entries(project.files ?? {})) {
        if (files.has(file)) continue;
        files.set(file, indicesOf(entry).map((index) => modules[index]));
        projectOf.set(file, name);
      }
    }
  }
  return { files, globalSetup, projectOf };
}

/** `loadRecords`' inverse for the test files each `[records, files]` source answers for, as one dependency file. */
export function dumpRecords(sources) {
  const projects = {};
  const indices = new Map();
  const project = (name) => {
    if (!projects[name]) {
      projects[name] = { modules: [], globalSetup: [], files: {} };
      indices.set(name, new Map());
    }
    return projects[name];
  };
  const intern = (name, entries) => entries.map((entry) => {
    const known = indices.get(name);
    if (!known.has(entry)) known.set(entry, project(name).modules.push(entry) - 1);
    return known.get(entry);
  });
  for (const [records, files] of sources) {
    for (const file of files) {
      const entries = records.files.get(file);
      if (!entries) continue;
      const name = records.projectOf.get(file);
      const target = project(name);
      target.files[file] = intern(name, entries);
      target.globalSetup = [...new Set([...target.globalSetup, ...intern(name, records.globalSetup.get(name) ?? [])])];
    }
  }
  return { version: 1, projects };
}

/** The base directories (repository-relative) of every `import.meta.glob` in a module source. */
export function globBases(file, source) {
  const bases = new Set();
  for (const call of source.matchAll(/import\.meta\.glob\s*(?:<[^(]*>)?\s*\(\s*(\[[^\]]*\]|"[^"]*"|'[^']*'|`[^`]*`)/g)) {
    for (const [, pattern] of call[1].matchAll(/["'`]([^"'`]*)["'`]/g)) {
      if (pattern.startsWith("!")) continue;
      const fixed = [];
      for (const part of pattern.split("/")) {
        if (/[*?[\]{}()]/.test(part)) break;
        fixed.push(part);
      }
      const base = pattern.startsWith("/") ? posix.normalize(fixed.join("/")).replace(/^\/+/, "") : posix.normalize(posix.join(posix.dirname(file), fixed.join("/")));
      bases.add(base === "." ? "" : base.replace(/\/$/, ""));
    }
  }
  return [...bases];
}

/**
 * What differs between a record's tree and now: `files` maps each path to A (added),
 * D (deleted), M (modified) or ? (it differed from the commit when the run started,
 * so it may have changed either way); `existenceChanged(directory)` says whether a
 * directory above an added or deleted file exists now but not in the record's tree,
 * or the reverse; `packages` names the replaced npm packages;
 * `resolution` lists the directories whose package.json resolution fields or
 * tsconfig changed; `envs` the test environments whose packages changed;
 * `everything` the reason the whole suite runs, if any.
 */
export function changeSet({ files, packages = new Set(), resolution = [], envs = new Set(), everything, existenceChanged = () => true }) {
  const changed = new Set(files.keys());
  const listed = new Set();
  const touched = new Set();
  for (const [path, status] of files) {
    for (const directory of withAncestors(path)) {
      touched.add(directory);
      if (status !== "M") listed.add(directory);
    }
  }
  return { changed, listed, touched, packages, resolution: new Set(resolution), envs, everything, existenceChanged };
}

/**
 * Whether a record's entries reach a change. `context.ignoredChanged(path, time)` says
 * whether a gitignored path was modified after `time` or is gone (false when tracked),
 * and `context.globs.get(path)` the base directories of the globs a module holds.
 */
export function reaches(entries, change, context, time = 0) {
  for (const entry of entries) {
    if (entry.startsWith(`${RECORD_DIR}/`)) {
      const [kind, ...rest] = entry.slice(RECORD_DIR.length + 1).split("/");
      const value = rest.join("/");
      if (kind === "pkg" && change.packages.has(value)) return `${value} changed`;
      if (kind === "list" && change.listed.has(value)) return `a file was added or deleted under ${value || "the repository"}`;
      if (kind === "tree" && change.touched.has(value)) return `a change under ${value || "the repository"}`;
      if (kind === "failed") return "it failed when it last ran";
      if (kind === "env" && change.envs.has(value)) return `the ${value} environment changed`;
      continue;
    }
    if (change.changed.has(entry)) return `${entry} changed`;
    if (change.listed.has(entry) && change.existenceChanged(entry)) return `${entry || "the repository"} came to exist or ceased to`;
    if (context.ignoredChanged(entry, time)) return `${entry} (gitignored) changed after the record`;
    if (change.resolution.size > 0) {
      for (const directory of withAncestors(entry)) {
        if (change.resolution.has(directory)) return `resolution settings changed in ${directory || "the repository root"}`;
      }
    }
    for (const base of context.globs.get(entry) ?? []) {
      if (change.listed.has(base)) return `a file was added or deleted where ${entry} globs`;
    }
  }
  return undefined;
}

/**
 * The selection. `changesSince(commit, dirty)` gives the change set since a record's
 * tree (undefined when the commit is unknown here). Returns { all, reason } or
 * { all: false, files: Map<file, reason> }.
 */
export function selectTests({ records, testFiles, changesSince, context }) {
  const selected = new Map();
  const sets = new Map();
  const setFor = (commit, dirty) => {
    const key = `${commit}\n${dirty.join("\n")}`;
    if (!sets.has(key)) sets.set(key, changesSince(commit, dirty));
    return sets.get(key);
  };
  const usedSets = new Set();
  const projectFiles = new Map();
  for (const file of testFiles) {
    const entries = records.files.get(file);
    const commits = [];
    const dirty = [];
    let time = Infinity;
    for (const entry of entries ?? []) {
      if (entry.startsWith(`${RECORD_DIR}/commit/`)) commits.push(entry.slice(RECORD_DIR.length + "/commit/".length));
      else if (entry.startsWith(`${RECORD_DIR}/dirty/`)) dirty.push(entry.slice(RECORD_DIR.length + "/dirty/".length));
      else if (entry.startsWith(`${RECORD_DIR}/time/`)) time = Math.min(time, Number(entry.slice(RECORD_DIR.length + "/time/".length)));
    }
    // A record merged from two runs answers for the older one; one without a time, for none.
    if (time === Infinity) time = 0;
    if (commits.length === 0) {
      selected.set(file, entries ? "its record predates read recording" : "it has no record");
      continue;
    }
    const project = records.projectOf.get(file);
    if (!projectFiles.has(project)) projectFiles.set(project, []);
    projectFiles.get(project).push(file);
    for (const commit of commits) {
      const change = setFor(commit, dirty);
      if (!change) {
        selected.set(file, `its record's commit ${commit.slice(0, 10)} is unknown here`);
        break;
      }
      if (change.everything) return { all: true, reason: change.everything };
      usedSets.add(change);
      const reason = reaches(entries, change, context, time);
      if (reason) {
        selected.set(file, reason);
        break;
      }
    }
  }
  for (const [project, files] of projectFiles) {
    const setup = records.globalSetup.get(project) ?? [];
    for (const change of usedSets) {
      const reason = reaches(setup, change, context);
      if (!reason) continue;
      for (const file of files) if (!selected.has(file)) selected.set(file, `global setup: ${reason}`);
      break;
    }
  }
  return { all: false, files: selected };
}

/** The resolution-relevant part of a package.json, or null when it cannot be read. */
function resolutionOf(text) {
  try {
    const manifest = JSON.parse(text);
    return JSON.stringify(RESOLUTION_FIELDS.map((field) => manifest[field]));
  } catch {
    return null;
  }
}

/**
 * The change set since `commit` in this checkout: to the working tree (untracked files
 * included), or to the commit `to` when given (`--commit`).
 */
function gitChangesSince(commit, dirty, to) {
  if (git(["cat-file", "-e", `${commit}^{commit}`]) === undefined) return undefined;
  const read = (path) => (to ? git(["show", `${to}:${path}`]) : existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : undefined);
  const exists = (path) => (to ? git(["cat-file", "-e", `${to}:${path}`]) !== undefined : existsSync(join(root, path)));
  const files = new Map();
  const diff = (git(["diff", "--name-status", "--no-renames", "-z", commit, ...(to ? [to] : [])]) ?? "").split("\0");
  for (let index = 0; index + 1 < diff.length; index += 2) files.set(diff[index + 1], diff[index][0] === "A" ? "A" : diff[index][0] === "D" ? "D" : "M");
  if (!to) for (const path of (git(["ls-files", "--others", "--exclude-standard", "-z"]) ?? "").split("\0")) if (path) files.set(path, "A");
  for (const path of dirty) files.set(path, "?");

  const paths = [...files.keys()];
  const everything = paths.find((path) => RUN_EVERYTHING.some((pattern) => pattern.test(path)));
  if (everything) return changeSet({ files, everything: `${everything} changed` });

  const resolution = [];
  for (const path of paths) {
    const directory = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    if (/(?:^|\/)tsconfig[^/]*\.json$/.test(path) || path.startsWith("packages/tsconfig/")) {
      resolution.push(path.startsWith("packages/tsconfig/") ? "" : directory);
    } else if (/(?:^|\/)package\.json$/.test(path)) {
      const before = git(["show", `${commit}:${path}`]);
      const now = read(path);
      if (before === undefined || now === undefined || resolutionOf(before) !== resolutionOf(now)) resolution.push(directory);
    }
  }

  let packages = new Set();
  const envs = new Set();
  if (files.has("pnpm-lock.yaml")) {
    const lock = packageChanges(git(["show", `${commit}:pnpm-lock.yaml`]), read("pnpm-lock.yaml"));
    if (lock.all) return changeSet({ files, everything: `dependencies: ${lock.reason}` });
    packages = lock.packages;
    const toolchain = [...toolchainPackages(lock.base), ...toolchainPackages(lock.head)].find((name) => packages.has(name));
    if (toolchain) return changeSet({ files, everything: `the test toolchain changed (${toolchain})` });
    for (const env of ["happy-dom", "jsdom"]) {
      if ([...environmentPackages(lock.base, env), ...environmentPackages(lock.head, env)].some((name) => packages.has(name))) envs.add(env);
    }
  }
  const existence = new Map();
  const existenceChanged = (directory) => {
    if (directory === "") return false;
    if (!existence.has(directory)) {
      const unknown = dirty.some((path) => path === directory || path.startsWith(`${directory}/`));
      const then = git(["cat-file", "-e", `${commit}:${directory}`]) !== undefined;
      existence.set(directory, unknown || then !== exists(directory));
    }
    return existence.get(directory);
  };
  return changeSet({ files, packages, resolution, envs, existenceChanged });
}

/**
 * The context the selection needs from the checkout: when a recorded gitignored path
 * last changed, and the globs. A replay (`--commit`) compares commits, which hold no
 * ignored file.
 */
function checkoutContext(records, { replay = false } = {}) {
  const paths = new Set();
  for (const entries of records.files.values()) for (const entry of entries) if (entry && !entry.startsWith(`${RECORD_DIR}/`)) paths.add(entry);
  const ignored = new Set();
  if (paths.size > 0) {
    const result = spawnSync("git", ["check-ignore", "--stdin", "-z"], { cwd: root, input: [...paths].join("\0"), encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    for (const path of (result.stdout ?? "").split("\0")) if (path) ignored.add(path);
  }
  const modified = new Map();
  const globs = new Map();
  for (const file of (git(["grep", "-l", "-z", "import\\.meta\\.glob"]) ?? "").split("\0")) {
    if (!file || !paths.has(file)) continue;
    const bases = globBases(file, readFileSync(join(root, file), "utf8"));
    if (bases.length > 0) globs.set(file, bases);
  }
  return {
    globs,
    ignoredChanged(path, time) {
      if (replay || !ignored.has(path)) return false;
      if (!modified.has(path)) {
        try {
          modified.set(path, statSync(join(root, path)).mtimeMs);
        } catch {
          modified.set(path, Infinity);
        }
      }
      return modified.get(path) > time;
    },
  };
}

/** The checkouts whose records count, this one first: a worktree falls back to the main checkout's. */
function recordCheckouts() {
  const list = git(["worktree", "list", "--porcelain"]) ?? "";
  const main = list.split("\n").find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
  return [...new Set([root, ...(main ? [main] : [])])];
}

/** The records this checkout's own runs wrote. */
export function checkoutRecords(checkout = root) {
  return loadRecords(recordPaths(checkout));
}

/** `selectTests` for this checkout's working tree. */
export function checkoutSelection(records, testFiles, { changesSince = gitChangesSince, replay = false } = {}) {
  return selectTests({ records, testFiles, changesSince, context: checkoutContext(records, { replay }) });
}

/** Every test file of the checkout, tracked or not. */
export function checkoutTestFiles() {
  return (git(["ls-files", "--cached", "--others", "--exclude-standard"]) ?? "").split("\n").filter((file) => TEST_FILE.test(file) && existsSync(join(root, file)));
}

/**
 * This checkout's test-read records (the main checkout's as a fallback): `files` maps a test
 * file to its entries, and `staleness(testFiles)` says, for each of those files whose record
 * no longer describes the working tree (a file `test:affected` would select, unrecorded ones
 * included), why. Each file is judged on its own: a change that reruns everything stales only
 * the records it reaches. Null when there is no record.
 */
export function testReadRecords() {
  const sources = recordCheckouts().flatMap(recordPaths);
  if (sources.length === 0) return null;
  const all = loadRecords(sources);
  const changes = new Map();
  const changesSince = (commit, dirty) => {
    const key = `${commit}\n${dirty.join("\n")}`;
    if (!changes.has(key)) changes.set(key, gitChangesSince(commit, dirty));
    return changes.get(key);
  };
  return {
    files: all.files,
    staleness(testFiles) {
      const records = { ...all, files: new Map(testFiles.filter((file) => all.files.has(file)).map((file) => [file, all.files.get(file)])) };
      const context = checkoutContext(records);
      const stale = new Map();
      for (const file of testFiles) {
        const selection = selectTests({ records, testFiles: [file], changesSince, context });
        if (selection.all) stale.set(file, selection.reason);
        else if (selection.files.has(file)) stale.set(file, selection.files.get(file));
      }
      return stale;
    },
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const separator = argv.indexOf("--");
  const own = separator < 0 ? argv : argv.slice(0, separator);
  const passthrough = separator < 0 ? [] : argv.slice(separator + 1);
  if (own.includes("--base")) throw new Error("--base is gone: each test's record is diffed from the commit it was taken at, so the change needs no base; run without it (--commit <ref> replays one commit).");
  const listOnly = own.includes("--list");
  const planOnly = own.includes("--plan");
  const commitIndex = own.indexOf("--commit");
  const replay = commitIndex >= 0 ? own[commitIndex + 1] : undefined;
  if (commitIndex >= 0 && !replay) throw new Error("--commit needs a ref.");
  const changesSince = replay ? () => gitChangesSince(`${replay}^`, [], replay) : gitChangesSince;

  const testFiles = checkoutTestFiles();
  const sources = recordCheckouts().flatMap(recordPaths);
  const runner = [join(root, "scripts/test-runner.mjs")];
  let selection;
  if (sources.length === 0) selection = { all: true, reason: "no test has run in this checkout yet (`pnpm test` records what each test reads)" };
  else {
    selection = checkoutSelection(loadRecords(sources), testFiles, { changesSince, replay: Boolean(replay) });
  }

  if (selection.all) {
    if (planOnly) {
      console.log(JSON.stringify({ all: true, selected: testFiles.length, total: testFiles.length, broad: true }));
      return;
    }
    console.log(`test:affected: running everything: ${selection.reason}.`);
    if (listOnly) return;
    process.exitCode = spawnSync(process.execPath, [...runner, ...passthrough], { cwd: root, stdio: "inherit" }).status ?? 1;
    return;
  }
  const selected = [...selection.files.keys()].sort();
  if (planOnly) {
    const plan = { all: false, selected: selected.length, total: testFiles.length };
    console.log(JSON.stringify({ ...plan, broad: isBroad(plan, plan.total) }));
    return;
  }
  console.log(`test:affected: ${selected.length} of ${testFiles.length} test file(s).`);
  if (listOnly) {
    for (const file of selected) console.log(`  ${file}: ${selection.files.get(file)}`);
    return;
  }
  if (selected.length === 0) return;
  process.exitCode = spawnSync(process.execPath, [...runner, ...selected, ...passthrough], { cwd: root, stdio: "inherit" }).status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
