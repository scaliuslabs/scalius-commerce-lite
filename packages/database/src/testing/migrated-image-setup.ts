/**
 * Vitest global setup: build every migrated D1/Turso image the suite asks
 * for once, before the test processes start, so no test file pays for the
 * migrations inside its first test's time limit and no two workers build the
 * same image at once. The images live in a machine-wide, content-addressed
 * cache (`migratedImageCacheDirectory()`), so a fresh agent worktree starts
 * warm. The `beforeMigration` cut-offs are read from the test sources: every
 * migration a file that uses one names, for each provider it names, however the
 * cut-off reaches the call (a literal, a constant, a helper's argument). One
 * pass per provider builds them all, so a name that is no cut-off costs one
 * snapshot, and one the scan missed costs a test the chain inside its limit.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { runState, type RunState } from "../../../../scripts/test-read-recorder.mjs";
import { prebuildMigratedImages, pruneMigratedImageCache, type MigratedImageTarget } from "./migrated-image";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", ".astro", ".turbo", ".wrangler", ".git"]);
const TEST_FILE = /\.test\.(?:c|m)?[jt]sx?$/;
const MIGRATION = /["'`](\d{4}_\w*(?:\.sql)?)["'`]/g;
const TURSO = /["']turso["']/;

function testFiles(directory: string, found: string[] = []): string[] {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) testFiles(join(directory, entry.name), found);
    } else if (TEST_FILE.test(entry.name)) {
      found.push(join(directory, entry.name));
    }
  }
  return found;
}

/** The images the test sources request: the full D1 and Turso chains, and every cut-off for the providers its file names. */
export function requestedImages(roots = ["apps", "packages", "scripts"].map((name) => join(repoRoot, name))): MigratedImageTarget[] {
  const targets: MigratedImageTarget[] = [{ provider: "d1" }, { provider: "turso" }];
  for (const file of roots.flatMap((root) => testFiles(root))) {
    const source = readFileSync(file, "utf8");
    if (!source.includes("beforeMigration") || !source.includes("createMigratedSqlite")) continue;
    for (const [, beforeMigration] of source.matchAll(MIGRATION)) {
      targets.push({ provider: "d1", beforeMigration });
      if (TURSO.test(source)) targets.push({ provider: "turso", beforeMigration });
    }
  }
  return targets;
}

export default function setup(project: { provide(key: "scaliusRecordRun", value: RunState | undefined): void }): void {
  // The commit and changed paths the run starts from, asked of git once instead of in
  // every test process (scripts/vitest-setup.mjs, scripts/test-read-recorder.mjs).
  project.provide("scaliusRecordRun", runState());
  pruneMigratedImageCache();
  const started = Date.now();
  const { built } = prebuildMigratedImages(requestedImages());
  if (built > 0) console.log(`Built ${built} migrated test image(s) in ${((Date.now() - started) / 1000).toFixed(1)}s.`);
}
