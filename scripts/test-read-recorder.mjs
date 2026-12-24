/**
 * What a test reads outside its module graph, for `pnpm test:affected`
 * (scripts/test-affected.mjs).
 *
 * Vitest records the modules every test file loaded (`experimental.recordDependencies`
 * in vitest.config.ts) into node_modules/.vite/vitest/<hash>/dependencies.json. A
 * test also depends on what it reads with fs (a generated manifest, the migration
 * SQL, a directory listing), on the npm packages it loads, and on what the processes
 * it spawns read. This module records those in the test process (and, through
 * NODE_OPTIONS, in the Node processes a test spawns), and `scripts/vitest-setup.mjs`
 * hands them to Vitest's per-file record as extra entries under RECORD_DIR, so one
 * file holds a test's whole dependency record:
 *
 *   <path>                         a repository path the test read or stat-ed (or loaded)
 *   RECORD_DIR/list/<path>         a directory the test listed (readdir, opendir, glob)
 *   RECORD_DIR/pkg/<name>@<ver>    an npm package the test loaded or read
 *   RECORD_DIR/tree/<path>         everything under a directory (git grep, or any
 *                                  other git command but ls-files, reads its tree; a
 *                                  test that loads esbuild or rolldown, its package's src)
 *   RECORD_DIR/commit/<sha>        the commit the run started from
 *   RECORD_DIR/dirty/<path>        a path that differed from that commit at the start
 *   RECORD_DIR/env/<name>          the test environment (node, happy-dom)
 *   RECORD_DIR/time/<ms>           when the file's record was taken
 *   RECORD_DIR/failed/1            the file failed in the run that recorded it
 *
 * Every entry is a path under the repository root, so Vitest keeps it (it drops
 * node_modules paths and anything not absolute).
 */
import fs from "node:fs";
import childProcess from "node:child_process";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(import.meta.dirname, "..");
/** Bump the version when what an entry means changes: test:affected ignores records of another version. */
export const RECORD_DIR = ".scalius-record/v1";
export const LOG_ENV = "SCALIUS_TEST_READ_LOG";

const STATE = Symbol.for("scalius.testReadRecorder");
const PATH_FUNCTIONS = [
  "readFileSync", "readFile", "existsSync", "exists", "statSync", "stat", "lstatSync", "lstat", "accessSync", "access",
  "openSync", "open", "createReadStream", "readlinkSync", "readlink", "realpathSync", "realpath", "copyFileSync",
  "copyFile", "cpSync", "cp", "statfsSync", "statfs",
];
const PROMISE_FUNCTIONS = ["readFile", "stat", "lstat", "access", "open", "readlink", "realpath", "copyFile", "cp", "statfs"];
const LIST_FUNCTIONS = ["readdirSync", "readdir", "opendirSync", "opendir"];
const PROMISE_LIST_FUNCTIONS = ["readdir", "opendir"];
const GLOB_FUNCTIONS = ["globSync", "glob"];
const SPAWN_FUNCTIONS = ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"];
/** Children that run Node (they load the recorder through NODE_OPTIONS); any other child is opaque. */
const NODE_COMMANDS = new Set(["node", "pnpm", "npm", "npx", "tsx", "vitest", "wrangler", "astro", "vite"]);

/** The recorder's state, one per process (a reused test worker keeps it across files). */
export function recorderState() {
  // The fs functions are taken before the recorder patches them, so recording never records itself.
  globalThis[STATE] ??= {
    entries: new Set(),
    installed: false,
    log: undefined,
    appendToLog: false,
    packageDirs: new Map(),
    fs: {
      appendFileSync: fs.appendFileSync, existsSync: fs.existsSync, mkdirSync: fs.mkdirSync,
      readFileSync: fs.readFileSync, realpathSync: fs.realpathSync, unlinkSync: fs.unlinkSync,
    },
    spawnSync: childProcess.spawnSync,
    run: undefined,
  };
  return globalThis[STATE];
}

/** The package directory and name of a path inside node_modules, or undefined. */
function packageOf(path) {
  const marker = path.lastIndexOf("/node_modules/");
  if (marker < 0) return undefined;
  const rest = path.slice(marker + "/node_modules/".length).split("/");
  if (rest[0].startsWith(".")) return undefined; // .pnpm itself, .vite, .cache, .bin: runner state, not a package
  const segments = rest[0].startsWith("@") ? 2 : 1;
  if (rest.length < segments) return undefined;
  return { directory: path.slice(0, marker + "/node_modules/".length) + rest.slice(0, segments).join("/"), name: rest.slice(0, segments).join("/") };
}

// Taken when the recorder loads, before any test runs: a test that spies on or replaces
// JSON.parse (to prove its code never parses) must not see the recorder's own reads.
const parseJson = JSON.parse.bind(JSON);

/** The record entry of a package directory: its `name@version`, or its real path when it links a workspace package. */
function packageEntry(directory, state) {
  if (state.packageDirs.has(directory)) return state.packageDirs.get(directory);
  let entry;
  try {
    const real = state.fs.realpathSync(directory);
    if (real.startsWith(`${ROOT}/`) && !real.includes("/node_modules/")) entry = { link: real };
    else {
      const manifest = parseJson(state.fs.readFileSync(join(real, "package.json"), "utf8"));
      entry = manifest.name && manifest.version ? `${RECORD_DIR}/pkg/${manifest.name}@${manifest.version}` : undefined;
    }
  } catch {
    entry = undefined;
  }
  state.packageDirs.set(directory, entry);
  return entry;
}

function add(entry, state) {
  if (state.entries.has(entry)) return;
  state.entries.add(entry);
  if (state.appendToLog) {
    try {
      state.fs.appendFileSync(state.log, `${entry}\n`);
    } catch {
      // A test that removed the log directory loses only the child's later entries; the parent still records its own.
    }
  }
}

/** Records one path argument (string, Buffer or file URL; a descriptor is skipped: its open was recorded). */
export function recordPath(value, state = recorderState()) {
  let path;
  if (typeof value === "string") path = value.startsWith("file:") ? fileURLToPath(value) : value;
  else if (value instanceof URL) path = value.protocol === "file:" ? fileURLToPath(value) : undefined;
  else if (Buffer.isBuffer(value)) path = value.toString();
  if (!path) return;
  const absolute = isAbsolute(path) ? path : resolve(process.cwd(), path);
  if (absolute !== ROOT && !absolute.startsWith(`${ROOT}/`)) return;
  if (absolute.includes("/node_modules/")) {
    const owner = packageOf(absolute);
    if (!owner) return;
    const entry = packageEntry(owner.directory, state);
    if (typeof entry === "string") add(entry, state);
    else if (entry?.link) recordPath(entry.link + absolute.slice(owner.directory.length), state);
    return;
  }
  add(absolute === ROOT ? "" : absolute.slice(ROOT.length + 1), state);
}

function recordDirectory(kind, value, state) {
  const path = value instanceof URL ? fileURLToPath(value) : Buffer.isBuffer(value) ? value.toString() : String(value);
  const absolute = resolve(process.cwd(), path.startsWith("file:") ? fileURLToPath(path) : path);
  if (absolute !== ROOT && !absolute.startsWith(`${ROOT}/`)) return;
  if (absolute.includes("/node_modules/")) return recordPath(absolute, state);
  add(`${RECORD_DIR}/${kind}/${absolute === ROOT ? "" : absolute.slice(ROOT.length + 1)}`, state);
}

/** Records a listed directory: a file added or deleted under it reaches the test. */
export function recordList(directory, state = recorderState()) {
  recordDirectory("list", directory, state);
}

/** Records a directory tree: any change under it reaches the test. */
export function recordTree(directory, state = recorderState()) {
  recordDirectory("tree", directory, state);
}

/** The static directory a glob pattern starts in. */
function globBase(pattern, cwd) {
  const parts = String(pattern).split("/");
  const fixed = [];
  for (const part of parts) {
    if (/[*?[\]{}()!]/.test(part)) break;
    fixed.push(part);
  }
  return resolve(cwd, fixed.join("/") || ".");
}

function wrap(owner, name, before) {
  const original = owner[name];
  if (typeof original !== "function" || original.__scaliusRecorded) return;
  const wrapped = function (...args) {
    try {
      before(args);
    } catch {
      // Recording never changes what the call does.
    }
    return original.apply(this, args);
  };
  for (const key of Reflect.ownKeys(original)) {
    if (key !== "length" && key !== "name" && key !== "prototype") {
      try {
        Object.defineProperty(wrapped, key, Object.getOwnPropertyDescriptor(original, key));
      } catch {
        // A non-configurable property stays on the original only.
      }
    }
  }
  Object.defineProperty(wrapped, "__scaliusRecorded", { value: true });
  owner[name] = wrapped;
}

function commandOf(file) {
  return basename(String(file)).replace(/\.(?:c|m)?js$|\.cmd$|\.exe$/i, "");
}

/**
 * What a child reads that its own recorder cannot report: a Node child given an
 * environment without the recorder (a test that hands its child a clean env means
 * it), or any other program (git, sqlite3, bash). Records the repository paths among
 * its arguments, and git's tree.
 */
function recordOpaqueChild(file, args, options, shell, state) {
  const cwd = typeof options?.cwd === "string" || options?.cwd instanceof URL ? resolve(String(options.cwd instanceof URL ? fileURLToPath(options.cwd) : options.cwd)) : process.cwd();
  const words = shell ? String(file).split(/\s+/) : [String(file), ...(args ?? []).map(String)];
  const command = commandOf(words[0] ?? "");
  const recorded = !options?.env || options.env[LOG_ENV] === state.log;
  if ((NODE_COMMANDS.has(command) || words[0] === process.execPath) && recorded) return;
  for (const word of words.slice(1)) {
    const candidate = word.replace(/^['"]|['"]$/g, "").replace(/^--?[\w-]+=/, "");
    if (!candidate || candidate.startsWith("-")) continue;
    const absolute = resolve(cwd, candidate);
    if ((absolute === ROOT || absolute.startsWith(`${ROOT}/`)) && state.fs.existsSync(absolute)) recordPath(absolute, state);
  }
  // git reads the work tree it runs in (its cwd, or -C dir): ls-files lists it, grep and
  // the rest read it (grep only under its pathspecs).
  if (command === "git") {
    let index = 1;
    let directory = cwd;
    while (index < words.length && words[index].startsWith("-")) {
      if (words[index] === "-C") directory = resolve(directory, words[index + 1] ?? ".");
      index += words[index] === "-C" || words[index] === "-c" ? 2 : 1;
    }
    const subcommand = words[index];
    const separator = words.indexOf("--", index);
    const pathspecs = separator > 0 ? words.slice(separator + 1).filter((word) => !/[*?[]/.test(word)) : [];
    if (subcommand === "ls-files") recordList(directory, state);
    else if (subcommand === "grep" && pathspecs.length > 0) for (const pathspec of pathspecs) recordTree(resolve(directory, pathspec), state);
    else recordTree(directory, state);
  }
}

/** NODE_OPTIONS that loads the child recorder, added once. */
function withChildRecorder(nodeOptions = "") {
  const flag = `--import=${new URL("./test-read-child.mjs", import.meta.url).href}`;
  return nodeOptions.includes(flag) ? nodeOptions : `${nodeOptions} ${flag}`.trim();
}

/**
 * Patches fs, fs/promises and the module resolver of this process, once. With `log`,
 * the Node processes it spawns load the recorder too (NODE_OPTIONS) and append what
 * they read to the log; `child` marks a spawned process, whose entries go to the log.
 */
export function installRecorder({ log, child = false } = {}) {
  const state = recorderState();
  if (state.installed) return state;
  state.installed = true;
  state.log = log;
  state.appendToLog = child && Boolean(log);

  const first = (args) => recordPath(args[0], state);
  for (const name of PATH_FUNCTIONS) wrap(fs, name, first);
  for (const name of PROMISE_FUNCTIONS) wrap(fs.promises, name, first);
  const list = (args) => recordList(args[0], state);
  for (const name of LIST_FUNCTIONS) wrap(fs, name, list);
  for (const name of PROMISE_LIST_FUNCTIONS) wrap(fs.promises, name, list);
  for (const owner of [fs, fs.promises]) {
    for (const name of GLOB_FUNCTIONS) {
      wrap(owner, name, ([patterns, options]) => {
        const cwd = options?.cwd ? String(options.cwd instanceof URL ? fileURLToPath(options.cwd) : options.cwd) : process.cwd();
        for (const pattern of [patterns].flat()) recordList(globBase(pattern, cwd), state);
      });
    }
  }

  // Packages and repository modules Node itself resolves (the externalized packages of a
  // test, every import of a spawned Node script). A transformed module reaches Vitest's
  // own record; this covers what Vite never sees.
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const result = nextResolve(specifier, context);
      if (result?.url?.startsWith("file:")) {
        try {
          recordPath(result.url, state);
        } catch {
          // Recording never changes a resolution.
        }
      }
      return result;
    },
  });

  if (log) {
    // A child that inherits this environment (or spreads it into its own) loads the
    // recorder. An env the test builds without it stays as built: the child is opaque.
    process.env[LOG_ENV] = log;
    process.env.NODE_OPTIONS = withChildRecorder(process.env.NODE_OPTIONS);
    for (const name of SPAWN_FUNCTIONS) {
      const shell = name === "exec" || name === "execSync";
      wrap(childProcess, name, (call) => {
        const args = Array.isArray(call[1]) ? call[1] : undefined;
        const options = [call[1], call[2]].find((value) => value && typeof value === "object" && !Array.isArray(value));
        recordOpaqueChild(call[0], args, options, shell || Boolean(options?.shell), state);
      });
    }
  }
  syncBuiltinESMExports();
  return state;
}

/**
 * The commit a run starts from and the paths that differ from it then (changed or
 * untracked): a record is exact for that tree, so test:affected diffs from the commit
 * and counts those paths as changed too. Undefined outside a git checkout.
 */
export function runState(state = recorderState()) {
  const git = (args) => {
    const result = state.spawnSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    return result.status === 0 ? result.stdout : undefined;
  };
  const commit = git(["rev-parse", "HEAD"])?.trim();
  const changed = git(["diff", "--name-only", "--no-renames", "-z", "HEAD"]);
  const untracked = git(["ls-files", "--others", "--exclude-standard", "-z"]);
  if (!commit || changed === undefined || untracked === undefined) return undefined;
  return { commit, dirty: [...new Set([...changed.split("\0"), ...untracked.split("\0")].filter(Boolean))] };
}

/** Packages that read files in native code (esbuild's binary, rolldown's Rust), where no fs patch sees them. */
const NATIVE_READERS = [`${RECORD_DIR}/pkg/esbuild@`, `${RECORD_DIR}/pkg/rolldown@`];

/**
 * A test that loaded a native reader also depends on every file under its package's
 * src (the package root when it has none: the repository for scripts/ and rules/):
 * what such a bundler reads is not recorded, and it mostly bundles its own package.
 */
export function recordNativeReaders(testFile, state = recorderState()) {
  if (![...state.entries].some((entry) => NATIVE_READERS.some((prefix) => entry.startsWith(prefix)))) return;
  let directory = resolve(testFile, "..");
  while (directory.startsWith(`${ROOT}/`) && !state.fs.existsSync(join(directory, "package.json"))) directory = resolve(directory, "..");
  recordTree(state.fs.existsSync(join(directory, "src")) ? join(directory, "src") : directory, state);
}

/** A fresh log file for this process's children. */
export function newChildLog(state = recorderState()) {
  const directory = join(tmpdir(), "scalius-test-reads");
  state.fs.mkdirSync(directory, { recursive: true });
  const path = join(directory, `${process.pid}-${Date.now().toString(36)}.log`);
  state.fs.appendFileSync(path, "");
  process.once("exit", () => {
    try {
      state.fs.unlinkSync(path);
    } catch {
      // Already gone.
    }
  });
  return path;
}

/** The entries the children appended to the log so far. */
export function childEntries(log, state = recorderState()) {
  if (!log) return [];
  try {
    return state.fs.readFileSync(log, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
}
