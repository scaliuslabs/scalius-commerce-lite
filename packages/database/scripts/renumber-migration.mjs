#!/usr/bin/env node
// Two branches took one migration number. Merge main first, then move yours:
//
//   pnpm db:renumber <from> [to]     <from>: its number, or its full name when both hold that number
//
// It moves both SQL files, rewrites their ledger lines and every mention of the
// full name, rebuilds the lists derived from the files, and takes a snapshot of
// the merged schema, since the branch's own lacks what main added. A conflict in
// a snapshot or a generated file needs no care: take either side.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";

import { databaseRoot, JOURNAL, ledgerInsert, migrationFiles, sourceSha256, splitStatements, STATEMENT_BREAKPOINT, writeMigrationIndex } from "./migration-index.mjs";

const DIRECTORIES = ["migrations", "migrations/postgres"];
const MAIN = "mono-repo";

function git(root, ...args) {
  return spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

const snapshots = (root) => readdirSync(join(root, "migrations/meta")).filter((file) => /^\d{4}_snapshot\.json$/.test(file)).sort();

/** The merged schema as a Drizzle Kit snapshot, described from nothing: against an older one Drizzle Kit asks whether a column was renamed, and exits 0 unanswered. */
function drizzleSnapshot(root) {
  const out = join(root, "node_modules/.cache/renumber");
  rmSync(out, { recursive: true, force: true });
  const run = spawnSync("pnpm", ["exec", "drizzle-kit", "generate", "--dialect", "sqlite", "--schema", "src/schema/index.ts", "--out", relative(root, out), "--name", "merged"], {
    cwd: root, stdio: "inherit",
  });
  const described = join(out, "meta/0000_snapshot.json");
  if (run.status !== 0 || !existsSync(described)) throw new Error("Drizzle Kit could not describe the merged schema; nothing was moved.");
  return readFileSync(described, "utf8");
}

/** Moves one migration and returns its new name. Refuses before it changes anything. */
export function renumberMigration(root, from, to, snapshot = drizzleSnapshot) {
  const files = migrationFiles(root);
  const matches = files.filter((file) => file === `${from}.sql` || file.slice(0, 4) === String(from).padStart(4, "0"));
  if (matches.length === 0) throw new Error(`No migration is ${from}.`);
  if (matches.length > 1) throw new Error(`Name the one to move, ${matches.join(" or ")}: the other keeps the number.`);
  const oldName = matches[0].replace(/\.sql$/, "");
  const others = files.filter((file) => file !== matches[0]);
  const next = Number(others.at(-1)?.slice(0, 4) ?? -1) + 1;
  const number = String(to ?? next).padStart(4, "0");
  const taken = DIRECTORIES.flatMap((directory) => migrationFiles(root, directory)).find((file) => file.startsWith(`${number}_`) && file !== matches[0]);
  if (taken) throw new Error(`${number} is taken by ${taken}.`);
  // A branch with several: each still to move shares its number with one that stays.
  const numbers = [...new Set(others.map((file) => Number(file.slice(0, 4))))];
  if (Number(number) !== next || numbers.some((held, index) => held !== index + numbers[0])) {
    throw new Error(`Moving ${oldName} to ${number} leaves a gap: the next number here is ${String(next).padStart(4, "0")}. Merge ${MAIN} first.`);
  }
  if (git(root, "cat-file", "-e", `${MAIN}:./migrations/${oldName}.sql`).status === 0) throw new Error(`${oldName} is in ${MAIN}, and a merged migration never changes.`);
  for (const directory of DIRECTORIES) {
    if (!existsSync(join(root, directory, matches[0]))) throw new Error(`${directory}/${matches[0]} is missing.`);
  }

  const merged = snapshot(root);
  const newName = `${number}${oldName.slice(4)}`;
  const top = git(root, "rev-parse", "--show-toplevel").stdout.trim();
  for (const file of git(top, "grep", "-lzF", "--untracked", oldName).stdout.split("\0").filter(Boolean)) {
    const path = join(top, file);
    writeFileSync(path, readFileSync(path, "utf8").replaceAll(oldName, newName));
  }
  for (const directory of DIRECTORIES) renameSync(join(root, directory, `${oldName}.sql`), join(root, directory, `${newName}.sql`));
  const digest = sourceSha256(splitStatements(readFileSync(join(root, `migrations/${newName}.sql`), "utf8")));
  for (const directory of DIRECTORIES) {
    const path = join(root, directory, `${newName}.sql`);
    const sql = readFileSync(path, "utf8");
    const end = sql.lastIndexOf(STATEMENT_BREAKPOINT) + STATEMENT_BREAKPOINT.length;
    writeFileSync(path, `${sql.slice(0, end)}\n${ledgerInsert(newName, digest)}\n`);
  }
  for (const file of snapshots(root)) rmSync(join(root, "migrations/meta", file));
  writeFileSync(join(root, `migrations/meta/${number}_snapshot.json`), merged);
  if (!stillShared(root).length) writeMigrationIndex(root);
  return newName;
}

/** Migrations that hold one number with another: a branch with several is moved one after the other, and the last move rebuilds the lists. */
export const stillShared = (root) => migrationFiles(root).filter((file, index, all) => all.some((other, at) => at !== index && other.slice(0, 4) === file.slice(0, 4)));

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [from, to] = process.argv.slice(2);
  try {
    if (!from) throw new Error("Usage: pnpm db:renumber <from> [to]");
    const name = renumberMigration(databaseRoot, from, to);
    const shared = stillShared(databaseRoot);
    console.log(shared.length ? `Now ${name}. Go on with yours of ${shared.join(", ")}; the last one rebuilds the lists.` : `Now ${name}. ${JOURNAL} and the ledger list are rebuilt.`);
    const bare = git(databaseRoot, "grep", "-nwF", String(from).slice(0, 4), "--", ":/", ":(top,exclude)*.gen.*", ":(top,exclude)packages/database/migrations").stdout;
    if (bare) console.log(`These lines hold the old number alone; change the ones about your migration:\n${bare.replace(/^(.{0,200}).*$/gm, "$1")}`);
    if (!shared.length) process.exitCode = spawnSync(process.execPath, [join(databaseRoot, "scripts/check-migration-metadata.mjs")], { stdio: "inherit" }).status ?? 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
