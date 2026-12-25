#!/usr/bin/env node
/**
 * pnpm demo:store --export <dir> --source-db <sqlite file> [--media-source-dir <dir>] [--json]
 *
 * Turns a migrated SQLite database that holds a catalogue into the seed bundle a
 * control plane loads into new stores (docs/AUTOMATED-DEPLOYMENTS.md section 7):
 *
 *   bundle.json           contract, schema revision, row counts, sha256 of the other two files
 *   seed.sql              one transaction: the rows of EXPORTED_TABLES, then the catalogue projections
 *   media-manifest.json   one entry per media row, keyed by object key, with what references it
 *   media/<object key>    only with --media-source-dir
 *
 * It opens the one file read-only, has no network access, and reads no table outside
 * EXPORTED_TABLES. Everything is checked and rendered in memory first, so an export writes a
 * complete bundle or nothing (bundle.json last). Two exports of one database are byte-identical.
 * A bundle loads only at the schema revision it was exported at: to re-cut one for a new release,
 * migrate the source file, then export again.
 */
import { createHash } from "node:crypto";
import { createReadStream, readdirSync, readFileSync } from "node:fs";
import { copyFile, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export const DEMO_STORE_SEED_CONTRACT = "scalius-demo-store-seed/v1";
const LEDGER = "scalius_schema_migrations";
const MIGRATIONS = fileURLToPath(new URL("../packages/database/migrations/", import.meta.url));
const BUNDLE_ENTRIES = ["bundle.json", "seed.sql", "media-manifest.json", "media"];

/** The whole contract: the only tables read, parents before children (`category_closure` is rebuilt by triggers). */
export const EXPORTED_TABLES = Object.freeze([
  "media_folders", "media", "categories", "collections", "brands", "product_attributes", "products",
  "product_media", "product_option_definitions", "product_option_values", "product_variants",
  "product_variant_option_values", "product_attribute_values", "product_rich_content",
  "product_content_blocks", "product_bundles",
]);

/** Row filters beside `deleted_at IS NULL`. */
const ROW_FILTERS = {
  // product_media_insert_ready_guard aborts an insert whose asset is not ready.
  media: "\"status\" = 'ready'",
  // A legacy tab's block is recreated by the product_rich_content mirror trigger as the tab loads.
  product_content_blocks: "NOT EXISTS (SELECT 1 FROM \"product_rich_content\" AS \"legacy_tab\" "
    + "WHERE 'pcb_' || \"legacy_tab\".\"id\" = \"product_content_blocks\".\"id\")",
};

const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const formatRevision = (revision) => `${revision.version}/${revision.name}`;

function sample(entries, limit = 10) {
  const unique = [...new Set(entries.map(String))].sort();
  return unique.length <= limit ? unique.join(", ") : `${unique.slice(0, limit).join(", ")} and ${unique.length - limit} more`;
}

// ── Schema revision

/** `{ version, name, sourceSha256 }` of the newest migration file, from the ledger row it writes about itself. */
export function readCanonicalSchemaRevision() {
  const newest = readdirSync(MIGRATIONS).filter((file) => /^\d{4}_[a-z0-9_]+\.sql$/.test(file)).sort().at(-1);
  const row = new RegExp(`INSERT\\s+INTO\\s+[\`"]?${LEDGER}[\`"]?\\s*\\([^)]*\\)\\s*VALUES\\s*\\(\\s*(\\d+)\\s*,\\s*'([^']+)'\\s*,\\s*'([a-f0-9]{64})'`, "iu")
    .exec(newest ? readFileSync(path.join(MIGRATIONS, newest), "utf8") : "");
  if (!row || `${row[2]}.sql` !== newest) throw new Error(`Migration ${newest ?? "(none found)"} records no ${LEDGER} row of its own name, so the schema revision is unknown.`);
  return { version: Number(row[1]), name: row[2], sourceSha256: row[3] };
}

const tableExists = (database, table) => database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;

function assertSourceRevision(database) {
  const canonical = readCanonicalSchemaRevision();
  if (!tableExists(database, LEDGER)) {
    throw new Error(`The source database has no ${LEDGER} table, so its schema revision cannot be proven. Export from a database migrated by this repository.`);
  }
  const source = database.prepare(`SELECT "version", "name", "source_sha256" AS "sourceSha256" FROM "${LEDGER}" ORDER BY "version" DESC LIMIT 1`).get();
  if (!source || source.version !== canonical.version || source.name !== canonical.name || source.sourceSha256 !== canonical.sourceSha256) {
    throw new Error(
      `The source database is at schema revision ${source ? formatRevision(source) : "(none)"} (source_sha256 ${source?.sourceSha256}), but a portable demo-store seed `
      + `can only be exported at revision ${formatRevision(canonical)} (source_sha256 ${canonical.sourceSha256}). Migrate the source database first.`,
    );
  }
  return canonical;
}

// ── Reading the catalogue. Shape comes from PRAGMA, never a list here: a new column or reference is carried the day it lands.

export function openSourceDatabase(file) {
  return new DatabaseSync(file, { readOnly: true });
}

export function collectExportTables(database) {
  return new Map(EXPORTED_TABLES.map((name) => {
    if (!tableExists(database, name)) throw new Error(`The source database has no ${name} table.`);
    const columns = database.prepare(`PRAGMA table_info("${name}")`).all();
    const primaryKey = columns.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk).map((column) => column.name);
    if (primaryKey.length === 0) throw new Error(`Table ${name} declares no primary key, so its rows have no fixed order.`);
    const filters = [
      ...(columns.some((column) => column.name === "deleted_at") ? ["\"deleted_at\" IS NULL"] : []),
      ...(ROW_FILTERS[name] ? [ROW_FILTERS[name]] : []),
    ];
    // Categories load by depth: the tree's guard inserts a child only under a live parent.
    const order = [...(name === "categories" ? ["depth"] : []), ...primaryKey].map((column) => `"${column}"`).join(", ");
    const rows = database.prepare(
      `SELECT ${columns.map((column) => `"${column.name}"`).join(", ")} FROM "${name}"${filters.length ? ` WHERE ${filters.join(" AND ")}` : ""} ORDER BY ${order}`,
    ).all();
    const edges = Map.groupBy(database.prepare(`PRAGMA foreign_key_list("${name}")`).all(), (row) => row.id);
    const foreignKeys = [...edges.values()].map((pairs) => ({ table: pairs[0].table, from: pairs.map((pair) => pair.from), to: pairs.map((pair) => pair.to) }));
    return [name, { name, columns, primaryKey, foreignKeys, rows }];
  }));
}

// ── Preconditions: an export refuses, naming the rows, and never repairs.

const rowKey = (columns, row) => JSON.stringify(columns.map((column) => String(row[column])));
const identity = (table, row) => table.primaryKey.map((column) => String(row[column])).join("/");

export function assertExportPreconditions(database, tables) {
  const variants = tables.get("product_variants").rows;
  const reserved = variants.filter((row) => Number(row.reserved_stock) !== 0);
  if (reserved.length > 0) {
    throw new Error(`${reserved.length} exported product_variants row(s) carry non-zero reserved_stock: `
      + `${sample(reserved.map((row) => `${row.id} (sku ${row.sku}, reserved ${row.reserved_stock})`))}. Release or settle those reservations before exporting.`);
  }

  const products = new Set(tables.get("products").rows.map((row) => row.id));
  const skus = new Set(variants.map((row) => row.id));
  const orderLines = database.prepare("SELECT DISTINCT \"id\", \"product_id\", \"variant_id\" FROM \"order_items\"").all()
    .filter((row) => products.has(row.product_id) || skus.has(row.variant_id));
  if (orderLines.length > 0) {
    throw new Error(`order_items holds order line(s) that reference the exported catalog: ${sample(orderLines.map((row) => row.id))}. `
      + "Export from a store that never sold this catalogue.");
  }

  for (const table of tables.values()) {
    for (const { table: targetName, from, to } of table.foreignKeys) {
      const referencing = table.rows.filter((row) => from.every((column) => row[column] !== null));
      if (referencing.length === 0) continue;
      const target = tables.get(targetName);
      if (!target) {
        throw new Error(`${referencing.length} exported ${table.name} row(s) reference ${targetName} through ${from.join(", ")}, and ${targetName} is not part of the portable catalog: `
          + `${sample(referencing.map((row) => identity(table, row)))}. Clear the ${from.join(", ")} assignment on those rows before exporting a portable seed.`);
      }
      const targetColumns = to.every((column) => column !== null) ? to : target.primaryKey;
      const keys = new Set(target.rows.map((row) => rowKey(targetColumns, row)));
      const dangling = referencing.filter((row) => !keys.has(rowKey(from, row)));
      if (dangling.length > 0) {
        throw new Error(`${dangling.length} exported ${table.name} row(s) reference a ${targetName} row that is not itself exported through ${from.join(", ")}: `
          + `${sample(dangling.map((row) => identity(table, row)))}. That row is missing, soft-deleted or excluded: repoint or remove the references.`);
      }
    }
  }

  const media = tables.get("media").rows;
  const empty = media.filter((row) => typeof row.object_key !== "string" || row.object_key.trim() === "");
  if (empty.length > 0) throw new Error(`${empty.length} exported media row(s) carry an empty object_key: ${sample(empty.map((row) => row.id))}.`);
  const shared = [...Map.groupBy(media, (row) => row.object_key)].filter(([, rows]) => rows.length > 1);
  if (shared.length > 0) {
    throw new Error(`${shared.length} media object key(s) are claimed by more than one exported media row: ${sample(shared.map(([key, rows]) => `${key} (${rows.map((row) => row.id).join(", ")})`))}.`);
  }
}

// ── seed.sql

function sqlValue(value, table, column) {
  if (value === null) return "NULL";
  if (typeof value === "string" && !value.includes("\0")) return `'${value.replaceAll("'", "''")}'`;
  if (typeof value === "number" && Number.isFinite(value)) {
    return Number.isInteger(value) && /REAL|FLOA|DOUB/iu.test(column.type) ? `${value}.0` : String(value);
  }
  throw new Error(`${table}.${column.name} holds a value a portable demo-store seed cannot carry (a BLOB, a NUL byte or a non-finite number).`);
}

/**
 * The catalogue projections are derived, so they are not exported: the seed fills them with the
 * statements of migration 0091 (all but the last, which records the migration). Without them a
 * freshly seeded store lists no products.
 */
function projectionFill() {
  return readFileSync(path.join(MIGRATIONS, "0091_catalogue_projection_fill.sql"), "utf8")
    .split("--> statement-breakpoint").slice(0, -1).map((statement) => statement.trim());
}

function buildSeedSql(revision, tables) {
  const total = [...tables.values()].reduce((sum, table) => sum + table.rows.length, 0);
  return [
    "-- seed.sql: portable demo-store catalog seed.",
    `-- Contract: ${DEMO_STORE_SEED_CONTRACT}`,
    `-- Schema revision: ${formatRevision(revision)}`,
    `-- Migration source_sha256: ${revision.sourceSha256}`,
    `-- Rows: ${total} across ${tables.size} catalog tables; no orders, no customers, no admin users, no sessions, no settings.`,
    "-- Load it into a freshly migrated, empty catalog at that revision, with PRAGMA foreign_keys = ON.",
    "-- One transaction: a load over rows that already exist rolls back.",
    "",
    "BEGIN;",
    "PRAGMA defer_foreign_keys = ON;",
    "",
    ...[...tables.values()].flatMap((table) => table.rows.map((row) => `INSERT INTO "${table.name}" (${table.columns.map((column) => `"${column.name}"`).join(", ")}) `
      + `VALUES (${table.columns.map((column) => sqlValue(row[column.name], table.name, column)).join(", ")});`)),
    "",
    ...projectionFill(),
    "",
    "COMMIT;",
    "",
  ].join("\n");
}

// ── Media

function objectPath(directory, objectKey) {
  const resolved = path.resolve(directory, objectKey);
  if (path.isAbsolute(objectKey) || !resolved.startsWith(path.resolve(directory) + path.sep)) {
    throw new Error(`Media object key ${JSON.stringify(objectKey)} resolves outside the media directory.`);
  }
  return resolved;
}

/** The sha256 of every exported object under `directory`, after all are proven present and the size their row records. */
async function hashMediaObjects(directory, rows) {
  const missing = [];
  const mismatched = [];
  for (const row of rows) {
    const file = await stat(objectPath(directory, row.object_key)).catch(() => null);
    if (!file?.isFile()) missing.push(row.object_key);
    else if (file.size !== Number(row.size)) mismatched.push(`${row.object_key} (media row ${row.id} records ${row.size} bytes, file is ${file.size})`);
  }
  if (missing.length > 0) throw new Error(`${missing.length} exported media object(s) are missing from ${directory}: ${sample(missing)}.`);
  if (mismatched.length > 0) throw new Error(`${mismatched.length} exported media object(s) do not match the byte size recorded on their media row: ${sample(mismatched)}.`);
  const digests = new Map();
  for (const row of rows) {
    const hash = createHash("sha256");
    await pipeline(createReadStream(objectPath(directory, row.object_key)), hash);
    digests.set(row.object_key, hash.digest("hex"));
  }
  return digests;
}

/** What a loader must put in its object store, with every reference the bundle's own foreign keys carry. */
function buildMediaManifest(revision, tables, digests) {
  const byId = (key) => (a, b) => (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0);
  const attachments = tables.get("product_media").rows;
  const mediaOf = new Map(attachments.map((row) => [row.id, row.media_id]));
  const variants = tables.get("product_variants").rows.filter((row) => row.image_id !== null);
  const media = tables.get("media").rows;
  const number = (value) => (value === null ? null : Number(value));
  return {
    contract: DEMO_STORE_SEED_CONTRACT,
    schema: revision,
    mediaDirectory: digests ? "media" : null,
    count: media.length,
    objects: media.map((row) => ({
      id: row.id,
      objectKey: row.object_key,
      filename: row.filename,
      kind: row.kind,
      mimeType: row.mime_type,
      byteSize: Number(row.size),
      width: number(row.width),
      height: number(row.height),
      durationMs: number(row.duration_ms),
      sha256: digests?.get(row.object_key) ?? null,
      bytesIncluded: digests !== null,
      references: {
        folderId: row.folder_id,
        posterMediaId: row.poster_media_id,
        posterFor: media.filter((other) => other.poster_media_id === row.id).map((other) => other.id).sort(),
        productMedia: attachments.filter((other) => other.media_id === row.id)
          .map((other) => ({ productMediaId: other.id, productId: other.product_id, isPrimary: Number(other.is_primary) === 1, sortOrder: Number(other.sort_order) }))
          .sort(byId("productMediaId")),
        variantImages: variants.filter((other) => mediaOf.get(other.image_id) === row.id)
          .map((other) => ({ variantId: other.id, productId: other.product_id, productMediaId: other.image_id }))
          .sort(byId("variantId")),
      },
    })).sort(byId("objectKey")),
  };
}

// ── The export

/** Refuses an output directory that holds anything this exporter did not write; creates nothing. */
async function assertOwnDirectory(directory) {
  const entries = await readdir(directory).catch((error) => {
    if (error?.code === "ENOENT") return [];
    throw error;
  });
  const foreign = entries.filter((entry) => !BUNDLE_ENTRIES.includes(entry)).sort();
  if (foreign.length > 0) {
    throw new Error(`${directory} already holds ${foreign.join(", ")}, which this exporter did not write. Point --export at an empty directory or at a previous seed bundle.`);
  }
}

export async function runDemoStoreExport({ exportDir, sourceDb, mediaSourceDir = null, openDatabaseImpl = openSourceDatabase }) {
  const source = path.resolve(sourceDb);
  if (!(await stat(source).catch(() => null))?.isFile()) throw new Error(`No SQLite database exists at ${source}. --source-db must name a local SQLite file.`);
  if (mediaSourceDir && !(await stat(mediaSourceDir).catch(() => null))?.isDirectory()) {
    throw new Error(`No directory exists at ${path.resolve(mediaSourceDir)}. --media-source-dir must name the directory that holds the media objects.`);
  }
  const directory = path.resolve(exportDir);
  await assertOwnDirectory(directory);

  const database = openDatabaseImpl(source);
  let revision;
  let tables;
  try {
    revision = assertSourceRevision(database);
    tables = collectExportTables(database);
    assertExportPreconditions(database, tables);
  } finally {
    database.close();
  }
  const media = tables.get("media").rows;
  const digests = mediaSourceDir ? await hashMediaObjects(path.resolve(mediaSourceDir), media) : null;
  const seedSql = buildSeedSql(revision, tables);
  const mediaManifest = json(buildMediaManifest(revision, tables, digests));
  const counts = [...tables.values()].map((table) => ({ table: table.name, rows: table.rows.length }));
  const artifact = (filename, text) => ({ filename, bytes: Buffer.byteLength(text, "utf8"), sha256: sha256(text) });
  const bundle = {
    contract: DEMO_STORE_SEED_CONTRACT,
    schema: revision,
    tables: counts,
    rowTotal: counts.reduce((sum, entry) => sum + entry.rows, 0),
    media: {
      count: media.length,
      bytesIncluded: digests !== null,
      directory: digests ? "media" : null,
      totalBytes: media.reduce((sum, row) => sum + Number(row.size), 0),
    },
    artifacts: { seedSql: artifact("seed.sql", seedSql), mediaManifest: artifact("media-manifest.json", mediaManifest) },
  };

  // bundle.json declares the bundle complete: the old one goes first and the new one is written last.
  await mkdir(directory, { recursive: true });
  await rm(path.join(directory, "bundle.json"), { force: true });
  await rm(path.join(directory, "media"), { recursive: true, force: true });
  await writeFile(path.join(directory, "seed.sql"), seedSql);
  for (const row of digests ? media : []) {
    const destination = objectPath(path.join(directory, "media"), row.object_key);
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(objectPath(path.resolve(mediaSourceDir), row.object_key), destination);
  }
  await writeFile(path.join(directory, "media-manifest.json"), mediaManifest);
  await writeFile(path.join(directory, "bundle.json"), json(bundle));
  return { directory, source, ...bundle };
}

export async function main(argv = process.argv.slice(2), log = console.log) {
  const { values } = parseArgs({
    args: argv.filter((arg) => arg !== "--"),
    options: {
      export: { type: "string" }, "source-db": { type: "string" }, "media-source-dir": { type: "string" },
      json: { type: "boolean" }, help: { type: "boolean", short: "h" },
    },
  });
  const usage = "Usage: pnpm demo:store --export <dir> --source-db <sqlite file> [--media-source-dir <dir>] [--json]";
  if (values.help) return log(usage);
  if (!values.export || !values["source-db"]) throw new Error(usage);
  const summary = await runDemoStoreExport({ exportDir: values.export, sourceDb: values["source-db"], mediaSourceDir: values["media-source-dir"] });
  log(values.json ? JSON.stringify(summary, null, 2) : [
    `Seed bundle written to ${summary.directory}`,
    `Schema revision: ${formatRevision(summary.schema)}`,
    `Catalog: ${summary.rowTotal} rows across ${summary.tables.length} tables`,
    `Media: ${summary.media.count} assets${summary.media.bytesIncluded ? `, ${summary.media.totalBytes} bytes copied` : ", manifest only (no --media-source-dir)"}`,
  ].join("\n"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
