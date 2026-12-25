#!/usr/bin/env node
// Workspace typecheck: one TypeScript 7 build over every TypeScript project
// (project references, so shared, database, core, plugin-sdk and api-client
// are checked once and their dependants read declarations). The storefront's
// .astro files are in it: a content mapper (`contentMappers` in its tsconfig)
// turns each into TypeScript, and typecheck.test.mjs plants errors to prove it.
//
//   node scripts/typecheck.mjs         # everything
//   node scripts/typecheck.mjs --force # ignore the incremental build info
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// Every workspace project with a tsconfig, except the shared tsconfig package. New plugins join automatically.
const projects = ["apps", "packages", "plugins"]
  .flatMap((group) => readdirSync(join(root, group), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `${group}/${entry.name}`))
  .filter((project) => project !== "packages/tsconfig" && existsSync(join(root, project, "tsconfig.json")))
  .sort();

function run(...args) {
  const { status, error } = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit" });
  if (error) throw error;
  if (status !== 0) process.exit(status ?? 1);
}

const started = Date.now();
// The storefront imports this ignored file.
run("apps/storefront/scripts/generate-build-id.js");
// Two builders × two checkers stays well inside a 16 GB machine. A content mapper is a package's code, which tsc
// runs only when told to.
run("node_modules/typescript7/bin/tsc", "--build", "--runExternalCode", "--builders", "2", "--checkers", "2", ...process.argv.slice(2), ...projects);
console.log(`[typecheck] ${projects.length} projects: ${((Date.now() - started) / 1000).toFixed(1)}s`);
