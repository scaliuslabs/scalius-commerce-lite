#!/usr/bin/env node
// Workspace typecheck: one TypeScript 7 build over every TypeScript project
// (project references, so shared, database, core, plugin-sdk and api-client
// are checked once and their dependants read declarations), alongside the
// storefront's `astro check` (Volar, TypeScript 6) for the .astro files. The
// storefront check runs through Turborepo (`@scalius/storefront#typecheck`):
// it reads only the storefront, shared and api-client, so it is replayed from
// the cache when none of those changed. The two checks run at the same time.
//
//   node scripts/typecheck.mjs            # everything
//   node scripts/typecheck.mjs --no-astro # TypeScript projects only
//   node scripts/typecheck.mjs --force    # ignore the incremental build info
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const skipAstro = args.includes("--no-astro");
const tscArgs = args.filter((arg) => arg !== "--no-astro");

// Every workspace project with a tsconfig, except the storefront (astro check)
// and the shared tsconfig package. New plugins join automatically.
const projects = ["apps", "packages", "plugins"]
  .flatMap((group) => readdirSync(join(root, group), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `${group}/${entry.name}`))
  .filter((project) => project !== "apps/storefront" && project !== "packages/tsconfig")
  .filter((project) => existsSync(join(root, project, "tsconfig.json")))
  .sort();

/** Runs a command; `quiet` holds its output until it ends, so two checks do not interleave their lines. */
function run(command, commandArgs, { quiet = false } = {}) {
  const started = Date.now();
  const logPath = join(tmpdir(), `scalius-typecheck-${process.pid}-${started}.log`);
  const log = quiet ? openSync(logPath, "w") : null;
  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, { cwd: root, stdio: quiet ? ["ignore", log, log] : "inherit" });
    child.on("error", reject);
    child.on("close", (code) => {
      if (log !== null) {
        closeSync(log);
        process.stdout.write(readFileSync(logPath));
        rmSync(logPath, { force: true });
      }
      console.log(`[typecheck] ${[command, ...commandArgs].join(" ").replace(root + "/", "")}: ${((Date.now() - started) / 1000).toFixed(1)}s`);
      resolve(code ?? 1);
    });
  });
}

// Two builders × two checkers, beside one `astro check`, stays well inside a 16 GB machine.
const tsc = join(root, "node_modules/typescript7/bin/tsc");
const astro = skipAstro ? Promise.resolve(0) : run(process.execPath, [join(root, "scripts/turbo-run.mjs"), "typecheck", "--filter=@scalius/storefront"], { quiet: true });
const build = await run(process.execPath, [tsc, "--build", "--builders", "2", "--checkers", "2", ...tscArgs, ...projects]);
process.exit(build !== 0 ? build : await astro);
