import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { databaseRoot as ownRoot, FIRST_PROVIDER_NEUTRAL_MIGRATION, ledgerInsert, migrationIndex, sourceSha256 as sourcePayloadSha256, splitStatements } from "./migration-index.mjs";
import { migrationWriteFindings } from "./migration-writes.mjs";

// `--root` checks another copy (the renumber test's).
const rootFlag = process.argv.indexOf("--root");
const databaseRoot = rootFlag === -1 ? ownRoot : process.argv[rootFlag + 1];
const migrationsDir = join(databaseRoot, "migrations");
const metaDir = join(migrationsDir, "meta");
const postgresMigrationsDir = join(migrationsDir, "postgres");

// Drizzle Kit diffs the schema against the newest snapshot only, so meta/
// keeps just that one (`pnpm db:generate` runs `--prune` to remove the older
// ones after Drizzle Kit writes a new one; history keeps them). Several
// snapshots appear only after a merge: they must chain, so two branches that
// each generated a migration from the same parent fail here, and the later
// one moves with `pnpm db:renumber`, which takes a new snapshot.
//
// A migration newer than the newest snapshot changes no table, index or view:
// triggers and rows are not in a snapshot. A hand-written one that does starts
// from `drizzle-kit generate --custom`, which writes its snapshot.
const CHANGES_SNAPSHOT = /^(?:CREATE|ALTER|DROP)\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|VIEW)\b/i;

const sqlFiles = readdirSync(migrationsDir)
  .filter((file) => /^\d{4}_.+\.sql$/.test(file))
  .sort();
const snapshots = readdirSync(metaDir)
  .filter((file) => /^\d{4}_snapshot\.json$/.test(file))
  .sort();
const journal = JSON.parse(
  readFileSync(join(metaDir, "_journal.json"), "utf8"),
);
const postgresSqlFiles = readdirSync(postgresMigrationsDir)
  .filter((file) => /^\d{4}_.+\.sql$/.test(file))
  .sort();

const sqlById = new Map(sqlFiles.map((file) => [file.slice(0, 4), file]));
const snapshotIds = new Set(snapshots.map((file) => file.slice(0, 4)));
const snapshotMetadata = snapshots.map((file) => ({
  file,
  value: JSON.parse(readFileSync(join(metaDir, file), "utf8")),
}));
const journalEntries = Array.isArray(journal.entries) ? journal.entries : [];
const journalById = new Map(
  journalEntries.map((entry) => [String(entry.tag).slice(0, 4), entry]),
);

const errors = [];

const snapshotFileByIdentity = new Map();
for (const { file, value } of snapshotMetadata) {
  const identity = typeof value.id === "string" ? value.id : "";
  if (!identity) {
    errors.push(`${file} has no snapshot id`);
    continue;
  }
  const existingFile = snapshotFileByIdentity.get(identity);
  if (existingFile) {
    errors.push(`${file} duplicates snapshot id ${identity} from ${existingFile}`);
  } else {
    snapshotFileByIdentity.set(identity, file);
  }
}

for (let index = 1; index < snapshotMetadata.length; index += 1) {
  const previous = snapshotMetadata[index - 1];
  const current = snapshotMetadata[index];
  if (current.value.prevId !== previous.value.id) {
    errors.push(
      `${current.file} parent ${String(current.value.prevId)} does not match ` +
        `${previous.file} id ${String(previous.value.id)}`,
    );
  }
}

for (const [id, file] of sqlById) {
  const entry = journalById.get(id);
  if (!entry) {
    errors.push(`${file} is missing from meta/_journal.json`);
    continue;
  }
  if (entry.tag !== file.replace(/\.sql$/, "")) {
    errors.push(`${file} journal tag mismatch: ${entry.tag}`);
  }
}

for (const [id, entry] of journalById) {
  if (!sqlById.has(id)) {
    errors.push(`Journal entry ${entry.tag} has no matching SQL migration`);
  }
}

for (const id of snapshotIds) {
  if (!sqlById.has(id)) {
    errors.push(`${id}_snapshot.json has no matching SQL migration`);
  }
}

const newestSnapshot = snapshots.at(-1)?.slice(0, 4) ?? null;
if (newestSnapshot === null) errors.push("meta/ has no Drizzle snapshot; drizzle-kit generate needs the newest one");
const chained = errors.length === 0;

for (const id of sqlById.keys()) {
  if (snapshotIds.has(id) || (newestSnapshot !== null && id <= newestSnapshot)) continue;
  const statements = splitStatements(readFileSync(join(migrationsDir, sqlById.get(id)), "utf8"));
  if (statements.some((statement) => CHANGES_SNAPSHOT.test(withoutLeadingComments(statement)))) {
    errors.push(`${sqlById.get(id)} changes a table, index or view and has no Drizzle snapshot`);
  }
}

const olderSnapshots = snapshots.slice(0, -1);
if (process.argv.includes("--prune")) {
  if (!chained) {
    console.error("Not pruning: fix the snapshot chain first (pruning would hide the break).");
  } else {
    for (const file of olderSnapshots) rmSync(join(metaDir, file));
    if (olderSnapshots.length > 0) console.log(`Pruned ${olderSnapshots.length} older snapshot(s); kept ${snapshots.at(-1)}.`);
    olderSnapshots.length = 0;
  }
}
if (olderSnapshots.length > 0 && chained) {
  // A merged chain is sound; `pnpm db:generate` prunes, and so does --prune.
  console.warn(
    `meta/ needs only the newest snapshot (${snapshots.at(-1)}); remove ${olderSnapshots.length} older one(s) with: ` +
      "node packages/database/scripts/check-migration-metadata.mjs --prune",
  );
}

function withoutLeadingComments(statement) {
  return statement.replace(/^\s*(?:--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/\s*)*/g, "").trimStart();
}

function containsExactSchemaLedgerInsert(statements, file, sourceSha256) {
  const ledgerStatements = statements.filter((statement) =>
    /^INSERT\s+INTO\s+[`"]?scalius_schema_migrations[`"]?\b/i.test(statement),
  );
  if (ledgerStatements.length !== 1 || ledgerStatements[0] !== statements.at(-1)) {
    return false;
  }
  const normalized = ledgerStatements[0]
    .replace(/[`"]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return normalized.replace(/;$/, "") === ledgerInsert(file.replace(/\.sql$/, ""), sourceSha256).replace(/;$/, "");
}

function unsafeTransactionStatement(statements) {
  return statements.find((statement) => {
    const executable = withoutLeadingComments(statement);
    return /^(?:BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|VACUUM|ATTACH|DETACH|PRAGMA|ALTER\s+SYSTEM|CREATE\s+DATABASE|DROP\s+DATABASE)\b/i
      .test(executable)
      || /^(?:CREATE\s+(?:UNIQUE\s+)?INDEX|DROP\s+INDEX|REINDEX)\s+CONCURRENTLY\b/i
        .test(executable);
  });
}

const upgradeFiles = sqlFiles.filter((file) =>
  Number(file.slice(0, 4)) >= FIRST_PROVIDER_NEUTRAL_MIGRATION,
);
for (let index = 0; index < upgradeFiles.length; index += 1) {
  const file = upgradeFiles[index];
  const expectedVersion = FIRST_PROVIDER_NEUTRAL_MIGRATION + index;
  if (Number(file.slice(0, 4)) !== expectedVersion) {
    errors.push(`Provider-neutral migrations are not contiguous at ${expectedVersion}`);
  }
  if (!postgresSqlFiles.includes(file)) {
    errors.push(`${file} is missing its PostgreSQL sidecar`);
  }
  const source = readFileSync(join(migrationsDir, file), "utf8");
  const sourceStatements = splitStatements(source);
  const sourceSha256 = sourcePayloadSha256(sourceStatements);
  if (!containsExactSchemaLedgerInsert(sourceStatements, file, sourceSha256)) {
    errors.push(`${file} does not record its exact schema identity and source digest`);
  }
  if (unsafeTransactionStatement(sourceStatements)) {
    errors.push(`${file} contains a transaction-unsafe statement`);
  }
  if (postgresSqlFiles.includes(file)) {
    const postgres = readFileSync(join(postgresMigrationsDir, file), "utf8");
    const postgresStatements = splitStatements(postgres);
    if (!containsExactSchemaLedgerInsert(postgresStatements, file, sourceSha256)) {
      errors.push(`${file} PostgreSQL sidecar does not record its exact identity and source digest`);
    }
    if (unsafeTransactionStatement(postgresStatements)) {
      errors.push(`${file} PostgreSQL sidecar contains a transaction-unsafe statement`);
    }
  }
}

// A new migration declares the existing rows it rewrites (migration-writes.mjs).
for (const file of sqlFiles) {
  errors.push(...migrationWriteFindings(file, readFileSync(join(migrationsDir, file), "utf8")));
}

// Stores record the digest of what they ran, so a released migration keeps its
// bytes, whatever its ledger line and the generated list say. The newest
// release holds every earlier one's; a checkout without release tags has nothing to compare.
function git(...args) {
  const run = spawnSync("git", args, { cwd: databaseRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  return run.status === 0 ? run.stdout.trim() : "";
}
// The suffix setting orders v2.0.0-rc.2 before v2.0.0.
const release = git("-c", "versionsort.suffix=-", "for-each-ref", "--sort=-version:refname", "--count=1", "--format=%(refname:short)", "refs/tags/v*");
const released = release ? [...git("ls-tree", "-r", release, "migrations").matchAll(/^\d+ blob ([0-9a-f]+)\t(.+\.sql)$/gm)] : [];
const present = released.filter(([, , file]) => existsSync(join(databaseRoot, file)));
const hashes = present.length > 0 ? git("hash-object", "--no-filters", "--", ...present.map(([, , file]) => file)).split("\n") : [];
const unchanged = new Set(present.filter(([, blob], index) => blob === hashes[index]).map(([, , file]) => file));
for (const [, , file] of released) {
  if (!unchanged.has(file)) errors.push(`${file} differs from release ${release}: a deployed migration never changes, add a new one`);
}

for (const [file, content] of migrationIndex(databaseRoot)) {
  if (!existsSync(join(databaseRoot, file)) || readFileSync(join(databaseRoot, file), "utf8") !== content) {
    errors.push(`${file} does not match the migration files; run pnpm regen`);
  }
}

for (const file of postgresSqlFiles) {
  if (!upgradeFiles.includes(file)) {
    errors.push(`PostgreSQL sidecar ${file} has no provider-neutral migration`);
  }
}

/**
 * A snapshot kept from a branch describes another schema: `drizzle-kit generate` then asks whether a column was renamed
 * and writes nothing. The migrations up to the snapshot, run on an empty database, say what it must describe.
 */
function snapshotDifferences({ value }, database) {
  const differences = [];
  const compare = (what, described, built) => {
    const missing = built.filter((name) => !described.includes(name));
    const extra = described.filter((name) => !built.includes(name));
    if (missing.length + extra.length > 0) differences.push(`${what}${missing.length > 0 ? ` lacks ${missing.join(", ")}` : ""}${extra.length > 0 ? ` has ${extra.join(", ")}` : ""}`);
  };
  for (const table of Object.values(value.tables)) {
    compare(table.name, Object.keys(table.columns), database.prepare("SELECT name FROM pragma_table_xinfo(?)").all(table.name).map(({ name }) => name));
    for (const index of Object.values(table.indexes)) {
      // An expression has no column name here (null): the plain columns are enough to know another index.
      const built = database.prepare("SELECT name FROM pragma_index_info(?)").all(index.name).map(({ name }) => name);
      if (built.length !== index.columns.length || built.some((name, at) => name !== null && name !== index.columns[at].replaceAll('"', "").replace(/ (?:DESC|ASC)$/i, ""))) differences.push(`${table.name} has another ${index.name}`);
    }
  }
  return differences;
}

/** The primary key of every table, its columns in order. */
const primaryKeys = (database) => new Map(database.prepare(`SELECT tables.name AS "table", group_concat(columns.name, ', ' ORDER BY columns.pk) AS key
  FROM sqlite_master AS tables JOIN pragma_table_xinfo(tables.name) AS columns ON columns.pk > 0
  WHERE tables.type = 'table' GROUP BY tables.name`).all().map(({ table, key }) => [table, key]));

// The migrations, run once on an empty database: what the newest snapshot must
// describe, and the keys the newest release's tables had. While a store is
// updated its old and its new code run side by side for some minutes, and an
// upsert of the old code names the key it knows: a released table keeps its
// primary key, and another key is a table of a name of its own.
const describing = snapshotMetadata.at(-1)?.value.tables ? snapshotMetadata.at(-1) : null;
const described = describing && sqlFiles.findLast((file) => file.slice(0, 4) <= describing.file.slice(0, 4));
const releasedNames = new Set(released.map(([, , file]) => file.replace(/^migrations\//, "")));
const lastReleased = sqlFiles.findLast((file) => releasedNames.has(file));
if (describing || (lastReleased && lastReleased !== sqlFiles.at(-1))) {
  const database = new DatabaseSync(":memory:");
  let before = new Map();
  for (const file of sqlFiles) {
    database.exec(readFileSync(join(migrationsDir, file), "utf8").replace(/^INSERT INTO scalius_schema_migrations\b[^;]*;/gm, ""));
    if (file === lastReleased) before = primaryKeys(database);
    if (file !== described) continue;
    const differences = snapshotDifferences(describing, database);
    if (differences.length > 0) {
      errors.push(`${describing.file} does not describe the schema its migrations build (${differences.slice(0, 5).join("; ")}): describe the merged schema again, for your own migration with pnpm db:renumber`);
    }
  }
  for (const [table, key] of primaryKeys(database)) {
    if (before.has(table) && before.get(table) !== key) errors.push(`${table} has the primary key (${key}), in release ${release} it is (${before.get(table)}): a released table keeps its key, give the new one a name of its own and copy the rows`);
  }
  database.close();
}

if (errors.length > 0) {
  console.error("Migration metadata check failed:");
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}

console.log(
  `Migration metadata OK: ${sqlFiles.length} SQL files, ${journalEntries.length} journal entries, newest snapshot ${newestSnapshot}, ${upgradeFiles.length} provider-neutral upgrades.`,
);
