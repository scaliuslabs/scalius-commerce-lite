#!/usr/bin/env node
// Generated files merge themselves (.gitattributes, `merge=scalius-generated`).
// The merge driver only keeps our side and exits 0, so a merge, rebase or
// cherry-pick never stops on a generated file; it never runs a generator,
// because a driver runs per file while other files are still half-merged.
// After the merge, this script rebuilds every generated file from the merged
// sources, in dependency order.
//
//   pnpm regen         (node scripts/regen-after-merge.mjs)          regenerate, list what changed
//   pnpm regen:check   (node scripts/regen-after-merge.mjs --check)  same, exit 1 when anything changed (CI)
//   node scripts/regen-after-merge.mjs --install  define the merge driver in .git/config (once per clone)
//   node scripts/regen-after-merge.mjs --list     print the files the driver covers
//
// After a rebase, run it once at the end and commit the result: replayed
// commits keep the upstream side of every generated file.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { resolvePnpmExecutable } from "./dev-local-utils.mjs";
import { SOURCE_COMMIT } from "./generate-address-metadata.mjs";

const root = resolve(import.meta.dirname, "..");
export const MERGE_DRIVER = "scalius-generated";

const ADDRESS_GENERATOR = "scripts/generate-address-metadata.mjs";
const ADDRESS_DATA = "packages/shared/src/address-metadata.data.ts";

/**
 * Whether the address table needs its generator, which fetches pinned
 * upstream files: only when the table does not name the generator's pinned
 * source commit (a parser change is proven by the generator's own tests).
 */
export function addressMetadataStale() {
  return !readFileSync(join(root, ADDRESS_DATA), "utf8").includes(SOURCE_COMMIT);
}

/** The generators, in order: the address table feeds the Worker's text data; the agent contract feeds the SDK contract and the recipes. */
export const GENERATORS = [
  { name: "Migration lists", node: ["packages/database/scripts/migration-index.mjs"] },
  { name: "Address metadata", node: [ADDRESS_GENERATOR], when: addressMetadataStale },
  // The API Worker's Text-module copies of shared data (the address table among them).
  { name: "API Worker text data", node: ["scripts/generate-worker-text-data.mjs"] },
  { name: "API contract and SDK", pnpm: ["generate:sdk"], memo: true },
  { name: "Plugin SDK stable contract", node: ["scripts/plugin-contract.mjs"] },
  { name: "CLI recipes", pnpm: ["--filter", "scalius", "generate:recipes"] },
  { name: "Bundled plugins", node: ["scripts/plugins.mjs", "build"] },
  { name: "Storefront page phrases", node: ["apps/storefront/scripts/page-phrases.mjs"] },
  { name: "Dashboard route tree", run: generateRouteTree },
  {
    name: "Plugin SDK ABI declarations",
    // The public export ships no tests, so its checkout has no seal to run; the private CI seals it.
    requires: "packages/shared/src/plugins/abi.snapshot.test.ts",
    memo: true,
    pnpm: ["exec", "vitest", "run", "packages/shared/src/plugins/abi.snapshot.test.ts", "--project", "pure", "-u", "-t", "seals the SDK export map"],
  },
];

function git(args, input) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8", input, maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

/** Files whose merge attribute names the generated-file driver, one a generator has just added included. */
export function generatedFiles() {
  const files = git(["ls-files", "-z", "-co", "--exclude-standard"]).split("\0").filter(Boolean);
  const out = git(["check-attr", "-z", "--stdin", "merge"], files.join("\0")).split("\0");
  const covered = [];
  for (let index = 0; index + 2 < out.length; index += 3) {
    if (out[index + 2] === MERGE_DRIVER) covered.push(out[index]);
  }
  return covered;
}

/**
 * A hash of every tracked and untracked file's contents (generated files
 * included) and the Node version. A `memo` generator is skipped when this is
 * what it was after its last successful run: no source, no generated file and
 * no tool changed, so it would write nothing.
 */
function treeFingerprint() {
  const files = git(["ls-files", "-z", "-co", "--exclude-standard"]).split("\0").filter((file) => file && existsSync(join(root, file)));
  const hash = createHash("sha256").update(process.version).update(files.join("\n"));
  for (let index = 0; index < files.length; index += 1000) hash.update(git(["hash-object", "--", ...files.slice(index, index + 1000)]));
  return hash.digest("hex");
}

const stampPath = (generator) => join(root, "node_modules/.cache/regen", `${generator.name.replace(/\W+/gu, "-").toLowerCase()}.sha256`);

/**
 * Contents and times of the generated files. Some generators (openapi-ts, the
 * agent contract writers) rewrite every file with identical bytes; a newer
 * mtime makes `tsc --build` recheck the project and Vitest rerun its tests,
 * so `restoreUnchangedTimes` puts the old times back on any file whose bytes did not change.
 */
export function snapshotFiles(paths) {
  const snapshot = new Map();
  for (const path of paths) {
    if (existsSync(path)) snapshot.set(path, { bytes: readFileSync(path), stat: statSync(path) });
  }
  return snapshot;
}

export function restoreUnchangedTimes(snapshot) {
  for (const [path, { bytes, stat }] of snapshot) {
    if (existsSync(path) && statSync(path).mtimeMs !== stat.mtimeMs && readFileSync(path).equals(bytes)) utimesSync(path, stat.atime, stat.mtime);
  }
}

/**
 * The files whose bytes are not what the snapshot holds: rewritten, added or
 * deleted. Compared with the files as they were, never with the last commit:
 * a stale file that was already edited or uncommitted is stale all the same.
 */
export function changedSince(snapshot, paths) {
  return [...new Set([...snapshot.keys(), ...paths])].filter((path) => {
    const before = snapshot.get(path)?.bytes;
    const now = existsSync(path) ? readFileSync(path) : undefined;
    return before && now ? !before.equals(now) : before !== now;
  });
}

/** TanStack Router's own generator, with the dashboard's Vite plugin options. */
async function generateRouteTree() {
  const appRoot = join(root, "apps/admin-v2");
  const fromPlugin = createRequire(createRequire(join(appRoot, "package.json")).resolve("@tanstack/router-plugin/package.json"));
  const { Generator, getConfig } = await import(pathToFileURL(fromPlugin.resolve("@tanstack/router-generator")).href);
  const config = getConfig({ target: "react", autoCodeSplitting: true }, appRoot);
  await new Generator({ config, root: appRoot }).run();
}

async function runGenerator(generator) {
  if (generator.requires && !existsSync(join(root, generator.requires))) {
    console.log(`\n> ${generator.name}: ${generator.requires} is not in this checkout, skipped`);
    return;
  }
  if (generator.when && !generator.when()) {
    console.log(`\n> ${generator.name}: inputs unchanged, skipped`);
    return;
  }
  if (generator.memo && existsSync(stampPath(generator)) && readFileSync(stampPath(generator), "utf8") === treeFingerprint()) {
    console.log(`\n> ${generator.name}: no source or generated file changed since its last run, skipped`);
    return;
  }
  console.log(`\n> ${generator.name}`);
  const started = Date.now();
  await runStep(generator);
  console.log(`  ${generator.name}: ${((Date.now() - started) / 1000).toFixed(1)}s`);
  if (generator.memo) {
    mkdirSync(join(root, "node_modules/.cache/regen"), { recursive: true });
    writeFileSync(stampPath(generator), treeFingerprint());
  }
}

async function runStep(generator) {
  if (generator.run) return generator.run();
  const [command, args] = generator.pnpm ? [resolvePnpmExecutable(), generator.pnpm] : [process.execPath, generator.node];
  const env = { ...process.env };
  delete env.SCALIUS_TEST_PASS; // the ABI test lives in the `pure` project, which both passes would drop
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", env });
  if (result.status !== 0) throw new Error(`${generator.name} failed (exit ${result.status ?? result.signal}).`);
}

function install() {
  git(["config", `merge.${MERGE_DRIVER}.name`, "Scalius generated file: keep one side, regenerate after the merge"]);
  // `true` leaves %A (our side) in place and exits 0.
  git(["config", `merge.${MERGE_DRIVER}.driver`, "true"]);
  console.log(`Merge driver ${MERGE_DRIVER} installed. After a merge or rebase run: node scripts/regen-after-merge.mjs`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--install")) return install();
  if (args.includes("--list")) return console.log(generatedFiles().join("\n"));
  const generated = () => generatedFiles().map((file) => join(root, file));
  const snapshot = snapshotFiles(generated());
  try {
    for (const generator of GENERATORS) await runGenerator(generator);
  } finally {
    restoreUnchangedTimes(snapshot);
  }
  const changed = changedSince(snapshot, generated()).map((path) => relative(root, path));
  if (changed.length === 0) {
    console.log("\nGenerated files are current.");
    return;
  }
  console.log(`\nRegenerated ${changed.length} file(s):\n${changed.map((file) => `  ${file}`).join("\n")}`);
  if (args.includes("--check")) {
    console.error("Generated files were stale; review and commit them.");
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
