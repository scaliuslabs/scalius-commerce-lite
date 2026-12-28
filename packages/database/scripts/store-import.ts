// Takes a shop from a copy of it into an empty database: Cloudflare D1, Turso or PostgreSQL.
//
//   pnpm store:import <copy> --to d1 --database <name> [--account <id>] [--wrangler-config <file>]
//   pnpm store:import <copy> --to d1 --state <folder>          (the local development database)
//   pnpm store:import <copy> --to turso [--file <new file>]    (else TURSO_DATABASE_URL and TURSO_AUTH_TOKEN)
//   pnpm store:import <copy> --to postgres                     (POSTGRES_DATABASE_URL, the direct address)
//
// <copy> is a shop's export (a .tar or its folder: database.sql, files.json,
// files/; one in parts is named …-part-1-of-3.tar, the others beside it), a PostgreSQL data dump, a SQLite file (a TursoDB or local D1 copy),
// or a D1 export (`export:d1-portable`'s folder).
//
//   --files <folder> | --files-bucket | --no-files   where an export's files go
//                      (the bucket: MEDIA_S3_URL, MEDIA_S3_ACCESS_KEY_ID, MEDIA_S3_SECRET_ACCESS_KEY)
//   --owner <email>    give this staff account a new password (asked for, or STORE_OWNER_PASSWORD)
//   --work <folder>    where it works; default ~/.scalius/store-imports/<one per copy and target>
//
// Every road goes through one SQLite file of this release: the copy is read into
// its own schema, brought to today's by the migrations (normalize-d1-export-core.ts),
// loaded by the loader each database already has, and every table is compared.
// Run it again after a stop: it goes on, and refuses a database that holds
// anything else.
import { execFileSync } from "node:child_process";
import { createHash, pbkdf2, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, lstat, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { connect as connectTurso } from "@tursodatabase/serverless";
import pg from "pg";
import { passwordProblem } from "@scalius/shared/password-policy";

import { createSqlitePortabilityManifest, createTursoPortabilityExecutor, verifySqlitePortabilityManifests, type SqlitePortabilityExecutor } from "../src/portability";
import { parseTursoDatabaseUrl } from "../src/provider";
import { CURRENT_DATABASE_SCHEMA_MIGRATIONS } from "../src/schema-contract";
import { readHiddenLine } from "../../../scripts/hidden-line.mjs";
import { writeD1RestoreSql } from "./d1-restore-sql";
import { D1_PORTABLE_EXPORT_FILENAME, defaultWranglerConfig, defaultWranglerEntry, exportD1PortableBundle, parseD1ExecuteTableNames, runWrangler, verifyD1PortableExportBundle } from "./export-d1-portable";
import { migrateSqliteToPostgres, parseTargetUrl } from "./migrate-sqlite-to-postgres";
import { normalizeD1ExportBundle } from "./normalize-d1-export";
import { normalizeSqliteDatabaseToTursoDatabase } from "./normalize-d1-export-core";
import { loadDumpIntoSqlite, outlineDump, type LedgerRow } from "./read-postgres-dump";
import type { S3Store } from "./s3-store";
import { loadSqliteSqlFile, readApplicationTableNames, sqliteSchemaStatements } from "./sqlite-provider-schema";
import { s3FromEnvironment } from "./store-backup";
import { withTarget } from "./store-move";
import { sha256File } from "./turso-upload-bundle";

type Row = Record<string, unknown>;
export type Query = (sql: string) => Promise<readonly Row[]>;
export type Tally = Record<string, { rows: number; sums: Record<string, string> }>;

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
const exists = (path: string) => lstat(path).then(() => true, () => false);

// ── The copy ─────────────────────────────────────────────────────────────────

export interface Source {
  kind: "dump" | "sqlite" | "d1";
  path: string;
  /** A shop's export: the folder that holds its files. */
  folder: string | null;
  /** The parts of an export in several archives that are not beside the one named. */
  absent?: number[];
}

/** An export too large for one archive: each part unpacks into the same folder, and the first holds the rows. */
const PART = /-part-(\d+)-of-(\d+)(\.tar)$/i;

async function archivesOf(input: string): Promise<{ archives: string[]; absent: number[] }> {
  const part = PART.exec(input);
  if (!part) return { archives: [input], absent: [] };
  const [archives, absent] = [[] as string[], [] as number[]];
  for (let number = 1; number <= Number(part[2]); number += 1) {
    const path = input.replace(PART, `-part-${number}-of-${part[2]}${part[3]}`);
    if (await exists(path)) archives.push(path);
    else absent.push(number);
  }
  if (absent.includes(1)) throw new Error(`The export is in ${part[2]} parts and the first, which holds the shop's data, is not beside ${basename(input)}. Download it into the same folder.`);
  return { archives, absent };
}

async function sourceOfFolder(folder: string): Promise<Source | null> {
  if (await exists(join(folder, "database.sql"))) return { kind: "dump", path: join(folder, "database.sql"), folder };
  if (await exists(join(folder, D1_PORTABLE_EXPORT_FILENAME))) {
    await verifyD1PortableExportBundle(folder);
    return { kind: "d1", path: join(folder, D1_PORTABLE_EXPORT_FILENAME), folder: null };
  }
  for (const name of ["canonical.sqlite3", "source.sqlite3"]) if (await exists(join(folder, name))) return { kind: "sqlite", path: join(folder, name), folder: null };
  return null;
}

/** What `input` is; an archive is unpacked into `work`. */
export async function openSource(input: string, work: string): Promise<Source> {
  const found = await stat(input).catch(() => null);
  if (!found) throw new Error(`There is no ${input}.`);
  let folder = found.isDirectory() ? input : null;
  let absent: number[] = [];
  if (!folder && /\.(tar|tar\.gz|tgz)$/i.test(input)) {
    const parts = await archivesOf(input);
    absent = parts.absent;
    folder = join(work, "export");
    await rm(folder, { recursive: true, force: true });
    await mkdir(folder, { recursive: true, mode: 0o700 });
    for (const archive of parts.archives) execFileSync("tar", ["-xf", archive, "-C", folder], { stdio: ["ignore", "ignore", "inherit"] });
  }
  if (folder) {
    const inside = await sourceOfFolder(folder) ?? await (async () => {
      const entries = await readdir(folder, { withFileTypes: true });
      const only = entries.filter((entry) => entry.isDirectory());
      return only.length === 1 ? sourceOfFolder(join(folder, only[0]!.name)) : null;
    })();
    if (!inside) throw new Error(`${input} is not a copy of a shop: it holds no database.sql, ${D1_PORTABLE_EXPORT_FILENAME} or SQLite file.`);
    return { ...inside, absent };
  }
  const head = Buffer.alloc(65_536);
  const handle = await open(input, "r");
  let text: string;
  try {
    text = head.subarray(0, (await handle.read(head, 0, head.length, 0)).bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
  if (text.startsWith("SQLite format 3\0")) return { kind: "sqlite", path: input, folder: null };
  if (/^(COPY |TRUNCATE |-- PostgreSQL database dump)/m.test(text)) return { kind: "dump", path: input, folder: null };
  if (/^(PRAGMA|CREATE TABLE|INSERT INTO)\b/m.test(text)) return { kind: "d1", path: input, folder: null };
  throw new Error(`${input} is not a copy of a shop this command reads: an export (.tar), a PostgreSQL data dump, a SQLite file or a D1 export.`);
}

// ── Its release ──────────────────────────────────────────────────────────────

/** What to do with a copy of the release whose migration list is `ledger`. */
export function releaseOf(ledger: readonly LedgerRow[]): { name: string; before?: string; behind: number } {
  const current = CURRENT_DATABASE_SCHEMA_MIGRATIONS;
  const newest = ledger.at(-1)?.name ?? "none";
  if (ledger.length === 0) throw new Error("The copy has no list of applied migrations, so its release cannot be told. Either it is not a whole copy (make or download it again) or it is older than this command reads.");
  if (ledger.length > current.length) throw new Error(`The copy is of a newer release (migration ${newest}) than this checkout (${current.at(-1)!.name}). Update the checkout (git pull), then run this again.`);
  const differs = ledger.findIndex((row, index) => row.name !== current[index]!.name || row.version !== current[index]!.version || row.sourceSha256 !== current[index]!.sourceSha256);
  if (differs !== -1) throw new Error(`The copy's migration ${ledger[differs]!.name} is not this checkout's. It was made by another line of the code: check out that release, then run this again.`);
  const behind = current.length - ledger.length;
  return { name: newest, behind, ...(behind > 0 ? { before: `${current[ledger.length]!.name}.sql` } : {}) };
}

const ledgerIn = (path: string): LedgerRow[] => {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    if (!database.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'scalius_schema_migrations'").get()) return [];
    return database.prepare("SELECT version, name, source_sha256 FROM scalius_schema_migrations ORDER BY version").all()
      .map((row) => ({ version: Number(row.version), name: String(row.name), sourceSha256: String(row.source_sha256) }));
  } finally {
    database.close();
  }
};

// ── Counts and sums ──────────────────────────────────────────────────────────

const onSqlite = (database: DatabaseSync): Query => async (sql) => database.prepare(sql).all() as Row[];

/** The application's tables of `database`, each with its whole-number columns. */
function shapeOf(database: DatabaseSync): Map<string, string[]> {
  return new Map(readApplicationTableNames(database).map((table) => [table, database.prepare(`PRAGMA table_info(${quote(table)})`).all()
    .filter((column) => /INT/i.test(String(column.type))).map((column) => String(column.name))]));
}

/** Every table's rows and the sum of each whole-number column: the same words on every database. */
export async function tally(query: Query, shape: ReadonlyMap<string, readonly string[]>): Promise<Tally> {
  const out: Tally = {};
  for (const [table, columns] of shape) {
    const [found] = await query(`SELECT CAST(count(*) AS TEXT) AS n${columns.map((column, index) => `, CAST(coalesce(sum(${quote(column)}), 0) AS TEXT) AS s${index}`).join("")} FROM ${quote(table)}`);
    out[table] = { rows: Number(found!.n), sums: Object.fromEntries(columns.map((column, index) => [column, String(found![`s${index}`])])) };
  }
  return out;
}

export function differences(source: Tally, target: Tally): string[] {
  return Object.entries(source).flatMap(([table, { rows, sums }]) => {
    const other = target[table];
    if (!other) return [`${table} is not there`];
    if (other.rows !== rows) return [`${table}: ${rows} rows in the copy, ${other.rows} in the database`];
    return Object.entries(sums).filter(([column, sum]) => other.sums[column] !== sum).map(([column, sum]) => `${table}.${column}: sum ${sum} in the copy, ${other.sums[column]} in the database`);
  });
}

/** The numbers an owner knows the shop by. */
export async function shopNumbers(query: Query): Promise<string[]> {
  const places = new Map((await query("SELECT currency_code AS c, CAST(max(currency_decimal_places) AS TEXT) AS d FROM orders GROUP BY currency_code")).map((row) => [String(row.c), Number(row.d)]));
  const money = (currency: string, minor: unknown) => `${currency} ${(Number(minor) / 10 ** (places.get(currency) ?? 2)).toFixed(places.get(currency) ?? 2)}`;
  const orders = await query("SELECT status AS k, CAST(count(*) AS TEXT) AS n FROM orders GROUP BY status ORDER BY status");
  const totals = await query("SELECT currency_code AS k, CAST(sum(total_amount_minor) AS TEXT) AS s FROM orders GROUP BY currency_code ORDER BY currency_code");
  const payments = async (status: string) => (await query(`SELECT currency AS k, CAST(count(*) AS TEXT) AS n, CAST(sum(amount_minor) AS TEXT) AS s FROM order_payments WHERE status = '${status}' GROUP BY currency ORDER BY currency`))
    .map((row) => `${money(String(row.k), row.s)} in ${row.n}`).join(", ") || "none";
  const one = async (sql: string) => String((await query(sql))[0]!.n);
  return [
    `orders ${orders.reduce((sum, row) => sum + Number(row.n), 0)} (${orders.map((row) => `${row.k} ${row.n}`).join(", ") || "none"})`,
    `order totals ${totals.map((row) => money(String(row.k), row.s)).join(", ") || "none"}`,
    `payments taken ${await payments("succeeded")}`,
    `money returned ${await payments("refunded")}`,
    `stock on hand ${await one("SELECT CAST(coalesce(sum(on_hand), 0) AS TEXT) AS n FROM inventory_levels")}`,
    `customers ${await one("SELECT CAST(count(*) AS TEXT) AS n FROM customers")}`,
    `products ${await one("SELECT CAST(count(*) AS TEXT) AS n FROM products")}`,
  ];
}

// ── The one file every road goes through ─────────────────────────────────────

export interface Copy {
  canonical: string;
  release: string;
  behind: number;
  /** Every table of the copy, brought to today's schema. */
  tally: Tally;
  /** The next order number the copy's counter would give, where it keeps one. */
  nextOrderNumber: string | null;
  /** Columns of the copy this release no longer has. */
  discarded: string[];
}

interface Kept extends Omit<Copy, "canonical"> { sourceSha256: string }

export async function prepareCopy(source: Source, work: string, sqliteBinary: string, log: (line: string) => void): Promise<Copy> {
  const canonical = join(work, "canonical.sqlite3");
  const keptPath = join(work, "copy.json");
  const { sha256: sourceSha256 } = await sha256File(source.path);
  const kept = await readFile(keptPath, "utf8").then((text) => JSON.parse(text) as Kept, () => null);
  if (kept?.sourceSha256 === sourceSha256 && await exists(canonical)) return { ...kept, canonical };

  const staging = join(work, "staging.sqlite3");
  for (const path of [canonical, staging, keptPath, join(work, "retired.sqlite3"), join(work, "postgres-checkpoint.json")]) await rm(path, { force: true });
  let nextOrderNumber: string | null = null;
  let release: ReturnType<typeof releaseOf>;
  if (source.kind === "dump") {
    log("reading the dump ...");
    const outline = await outlineDump(source.path);
    release = releaseOf(outline.ledger);
    await loadDumpIntoSqlite(source.path, staging, outline.sequences, release.before);
    nextOrderNumber = outline.sequences.get("scalius_compat.order_number_seq")?.toString() ?? null;
  } else {
    log("reading the copy ...");
    if (source.kind === "d1") await loadSqliteSqlFile(sqliteBinary, staging, source.path);
    else {
      // A copy may still have its write-ahead log beside it; this reads both and writes one file.
      const database = new DatabaseSync(source.path, { readOnly: true });
      try {
        database.exec(`VACUUM INTO ${literal(staging)}`);
      } finally {
        database.close();
      }
    }
    release = releaseOf(ledgerIn(staging));
  }

  const probe = new DatabaseSync(staging, { readOnly: true });
  const fromTurso = Boolean(probe.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'search_fts_terms'").get());
  probe.close();
  const evidence = await sha256File(staging);
  if (release.behind > 0) log(`the copy is of an earlier release (${release.name}); applying ${release.behind} newer migrations`);
  const receipt = await normalizeSqliteDatabaseToTursoDatabase({
    sourcePath: staging,
    sourceFilename: basename(source.path),
    sourceBytes: evidence.bytes,
    sourceSha256: evidence.sha256,
    targetDatabasePath: canonical,
    targetJournalMode: "delete",
    retiredSchemaArchivePath: join(work, "retired.sqlite3"),
    // A dump is read into this release's own schema; a file says which it is.
    sourceProvider: fromTurso ? "turso" : "d1",
  });

  const [before, after] = [new DatabaseSync(staging, { readOnly: true }), new DatabaseSync(canonical, { readOnly: true })];
  try {
    const shape = shapeOf(after);
    for (const [table, columns] of shape) {
      const there = new Set(before.prepare(`PRAGMA table_info(${quote(table)})`).all().map((column) => String(column.name)));
      if (there.size === 0) shape.delete(table);
      else shape.set(table, columns.filter((column) => there.has(column)));
    }
    const counted = await tally(onSqlite(before), shape);
    const wrong = differences(counted, await tally(onSqlite(after), shape));
    if (wrong.length > 0) throw new Error(`The copy changed while it was read:\n  ${wrong.join("\n  ")}`);
    const made: Kept = { sourceSha256, release: release.name, behind: release.behind, tally: counted, nextOrderNumber, discarded: [...receipt.discardedColumns] };
    await writeFile(keptPath, JSON.stringify(made), { mode: 0o600 });
    await rm(staging, { force: true });
    return { ...made, canonical };
  } finally {
    before.close();
    after.close();
  }
}

const NAMES = "SELECT type || ' ' || name AS name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE 'libsql_%' AND name NOT LIKE '__turso_%' AND name NOT LIKE '_cf_%' AND name NOT IN ('d1_migrations') ORDER BY 1";

/** Every table's rows, and the name of every table, index, view and trigger. */
async function contentOf(query: SqlitePortabilityExecutor["query"]) {
  const manifest = await createSqlitePortabilityManifest({ query }, { chunkSize: 1_000 });
  return { manifest, names: (await query(NAMES)).map((row) => String(row.name)) };
}

async function contentOfFile(path: string) {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    return await contentOf(async (sql, params = []) => database.prepare(sql).all(...params as never[]) as Row[]);
  } finally {
    database.close();
  }
}

async function assertSameContent(canonical: string, found: Awaited<ReturnType<typeof contentOf>>, where: string): Promise<void> {
  const expected = await contentOfFile(canonical);
  // An engine may word a trigger its own way (TursoDB writes LEFT OUTER JOIN for LEFT JOIN), so the schema's text is
  // left out of the comparison: the rows of every table and the name of every object are compared.
  const worded = { schemaDigest: "", fingerprint: "" };
  const issues = [...verifySqlitePortabilityManifests({ ...expected.manifest, ...worded }, { ...found.manifest, ...worded }).issues];
  const has = new Set(found.names);
  const lacking = expected.names.filter((name) => !has.has(name));
  if (lacking.length > 0) issues.push(`It lacks ${lacking.length} objects (${lacking.slice(0, 3).join(", ")}).`);
  if (issues.length > 0) throw new Error(`${where} does not hold what the copy holds. ${issues.slice(0, 6).join(" ")}\nIf it holds a shop or a load of another copy, make a new, empty database and run this again.`);
}

// ── The three databases ──────────────────────────────────────────────────────

export interface Target {
  /** Where it is, without any secret. */
  name: string;
  /** Whether it holds a table already. */
  holds(): Promise<boolean>;
  /** Loads the copy into an empty database, or goes on with its own load that was stopped. */
  load(copy: Copy, work: string, log: (line: string) => void): Promise<void>;
  /** Proves that it holds the copy and nothing else; answers queries over what it holds. */
  verify(copy: Copy, work: string): Promise<{ query: Query; done(): Promise<void> }>;
  /** Statements after the load, as one. */
  run(statements: readonly string[]): Promise<void>;
  /** How the shop is pointed at it. */
  next: string[];
}

const NOT_EMPTY = (name: string) => `${name} is not empty. This command loads only an empty database: make a new one and run it again.`;

export function postgresTarget(url: string): Target {
  const host = new URL(url).hostname.toLowerCase();
  const { database } = parseTargetUrl(url, host);
  const name = `PostgreSQL ${host}/${database}`;
  const holds = () => withTarget(url, async (client) => Number((await client.query("SELECT count(*) AS n FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p', 'v')")).rows[0].n) > 0);
  return {
    name,
    holds,
    async load(copy, work, log) {
      const checkpointPath = join(work, "postgres-checkpoint.json");
      try {
        await migrateSqliteToPostgres({ sourcePath: copy.canonical, checkpointPath, databaseUrl: url, acknowledgedTargetHost: host }, {
          onPart: (part, took) => { if (took !== undefined) log(`  ${part}: ${(took / 1000).toFixed(1)} s`); },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("must not contain public tables")) throw new Error(NOT_EMPTY(name));
        if (message.includes("does not match this source")) throw new Error(`${name} holds a load of another copy. Make a new, empty database and run this again.`);
        throw error;
      }
      // Order numbers go on from the newest order, or from the copy's own counter when that is further.
      await withTarget(url, async (client) => {
        await client.query("SELECT setval('scalius_compat.order_number_seq', GREATEST((SELECT coalesce(max(order_number), 1000) + 1 FROM orders), $1::bigint, (SELECT last_value + is_called::integer FROM scalius_compat.order_number_seq)), false)", [copy.nextOrderNumber ?? "1001"]);
      });
    },
    // The loader has read every row back and compared its digest before it answered.
    async verify() {
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      return { query: async (sql) => (await client.query(sql)).rows as Row[], done: () => client.end() };
    },
    async run(statements) {
      await withTarget(url, async (client) => {
        await client.query("BEGIN");
        for (const statement of statements) await client.query(statement);
        await client.query("COMMIT");
      });
    },
    next: [
      "Install POSTGRES_DATABASE_URL (or a Hyperdrive binding with its query cache off) and DATABASE_PROVIDER=postgres on the API Worker.",
      `Deploy with --database-provider postgres --database-target-host ${host}.`,
    ],
  };
}

export function tursoTarget(url: string, authToken: string): Target {
  const address = parseTursoDatabaseUrl(url).url;
  const name = `Turso ${new URL(address).host}`;
  const open = () => connectTurso({ url: address, authToken });
  const holds = async () => {
    const connection = open();
    try {
      return (await (await connection.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE 'libsql_%' LIMIT 1")).all()).length > 0;
    } finally {
      await connection.close();
    }
  };
  const read = async (copy: Copy) => {
    const executor = createTursoPortabilityExecutor({ url: address, authToken });
    await assertSameContent(copy.canonical, await contentOf((sql, params) => executor.query(sql, params)), name);
    return executor;
  };
  return {
    name,
    holds,
    async load(copy, _work, log) {
      // Whole or not at all, so a database that holds tables is either this load, finished, or another's.
      if (await holds()) return void await read(copy).then((executor) => executor.close?.());
      const database = new DatabaseSync(copy.canonical, { readOnly: true });
      let statements: string[];
      try {
        statements = sqliteSchemaStatements(database);
      } finally {
        database.close();
      }
      log(`sending ${statements.length} statements in one transaction ...`);
      const connection = open();
      try {
        await connection.batch(["PRAGMA defer_foreign_keys=ON", ...statements], { mode: "immediate" });
      } catch (error) {
        throw new Error(`Turso did not take the shop in one transaction (${error instanceof Error ? error.message.slice(0, 300) : String(error)}). Nothing was written. For a large shop write a file instead (--file) and upload it with Turso's own tool.`);
      } finally {
        await connection.close();
      }
    },
    async verify(copy) {
      const executor = await read(copy);
      return { query: (sql) => executor.query(sql), done: async () => executor.close?.() };
    },
    async run(statements) {
      const connection = open();
      try {
        await connection.batch([...statements], { mode: "immediate" });
      } finally {
        await connection.close();
      }
    },
    next: [
      "Install TURSO_DATABASE_URL, TURSO_AUTH_TOKEN and DATABASE_PROVIDER=turso on the API Worker.",
      `Deploy with --database-provider turso --database-target-host ${new URL(address).hostname}.`,
    ],
  };
}

export function tursoFileTarget(file: string): Target {
  const name = file;
  return {
    name,
    holds: () => exists(file),
    async load(copy) {
      if (await exists(file)) return void await assertSameContent(copy.canonical, await contentOfFile(file), name);
      const partial = `${file}.partial`;
      await rm(partial, { force: true });
      await copyFile(copy.canonical, partial);
      const database = new DatabaseSync(partial);
      // The form Turso's upload takes: a write-ahead log, checkpointed into the one file.
      database.exec("PRAGMA journal_mode=WAL; PRAGMA wal_checkpoint(TRUNCATE);");
      database.close();
      await rename(partial, file);
    },
    async verify(copy) {
      await assertSameContent(copy.canonical, await contentOfFile(file), name);
      const database = new DatabaseSync(file, { readOnly: true });
      return { query: onSqlite(database), done: async () => database.close() };
    },
    async run(statements) {
      const database = new DatabaseSync(file);
      try {
        database.exec(`BEGIN; ${statements.join("; ")}; COMMIT;`);
      } finally {
        database.close();
      }
    },
    next: [
      "The file is the shop as one TursoDB database. To run a shop on a Turso database, create an empty one and run this",
      "command again with its TURSO_DATABASE_URL and TURSO_AUTH_TOKEN instead of --file: that load is compared row by row.",
    ],
  };
}

export interface D1Options {
  database: string;
  /** The state folder of a local development database; a remote database without it. */
  state?: string;
  wranglerConfig?: string;
  wranglerEntry?: string;
  sqliteBinary: string;
}

export function d1Target(options: D1Options): Target {
  const entry = options.wranglerEntry ?? defaultWranglerEntry;
  const config = options.wranglerConfig ?? (options.state ? resolve(dirname(defaultWranglerConfig), "wrangler.local.jsonc") : defaultWranglerConfig);
  const where = options.state ? ["--local", "--persist-to", options.state] : ["--remote", "--yes"];
  const name = options.state ? `the local D1 database in ${options.state}` : `the D1 database ${options.database}`;
  const execute = (args: readonly string[]) => runWrangler(entry, ["d1", "execute", options.database, "--config", config, ...where, ...args]);
  const holds = async () => parseD1ExecuteTableNames(await execute(["--json", "--command", "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB '_cf_*' AND name NOT GLOB 'sqlite_*'"])).length > 0;

  /** What the database holds, as one SQLite file of the release. */
  async function readBack(work: string): Promise<string> {
    const output = join(work, "d1-read-back.sqlite3");
    for (const path of [output, `${output}.retired.sqlite3`]) await rm(path, { force: true });
    if (!options.state) {
      const bundle = join(work, "d1-read-back");
      await rm(bundle, { recursive: true, force: true });
      await exportD1PortableBundle({ database: options.database, outputDirectory: bundle, expectedBookmark: null, wranglerEntry: entry, wranglerConfig: config });
      await normalizeD1ExportBundle({ exportBundle: bundle, output, sqliteBinary: options.sqliteBinary });
      await rm(bundle, { recursive: true, force: true });
      return output;
    }
    const folder = join(options.state, "v3/d1/miniflare-D1DatabaseObject");
    const files = (await readdir(folder)).filter((file) => file.endsWith(".sqlite") && file !== "metadata.sqlite");
    if (files.length !== 1) throw new Error(`${folder} holds ${files.length} databases; this command reads back the only one. Use a state folder of its own.`);
    const flat = join(work, "d1-local.sqlite3");
    await rm(flat, { force: true });
    const local = new DatabaseSync(join(folder, files[0]!), { readOnly: true });
    try {
      local.exec(`VACUUM INTO ${literal(flat)}`);
    } finally {
      local.close();
    }
    const evidence = await sha256File(flat);
    await normalizeSqliteDatabaseToTursoDatabase({ sourcePath: flat, sourceBytes: evidence.bytes, sourceSha256: evidence.sha256, targetDatabasePath: output, targetJournalMode: "delete", sourceProvider: "d1" });
    await rm(flat, { force: true });
    return output;
  }

  return {
    name,
    holds,
    async load(copy, work, log) {
      // Each file is one transaction: a database with tables is this load, finished, or something else.
      if (await holds()) return;
      const folder = join(work, "d1-sql");
      await rm(folder, { recursive: true, force: true });
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const canonical = new DatabaseSync(copy.canonical, { readOnly: true });
      let written: Awaited<ReturnType<typeof writeD1RestoreSql>>;
      try {
        written = await writeD1RestoreSql(canonical, folder);
      } finally {
        canonical.close();
      }
      log(`writing ${written.rows} rows to D1 in ${written.files.length} file(s) ...`);
      for (const file of written.files) await execute(["--file", file]);
      await rm(folder, { recursive: true, force: true });
    },
    async verify(copy, work) {
      const path = await readBack(work).catch((error: unknown) => {
        throw new Error(`${name} could not be read back as a shop: ${error instanceof Error ? error.message.slice(0, 400) : String(error)}\nIf it holds something else or half a load, make a new, empty database and run this again.`);
      });
      await assertSameContent(copy.canonical, await contentOfFile(path), name);
      const database = new DatabaseSync(path, { readOnly: true });
      return { query: onSqlite(database), done: async () => { database.close(); await rm(path, { force: true }); } };
    },
    async run(statements) {
      await execute(["--command", statements.join("; ")]);
    },
    next: options.state
      ? [`Start the shop on it: pnpm dev --state ${options.state}`]
      : [`Put ${options.database} and its id into the API's wrangler config (d1_databases), then run pnpm run deploy.`],
  };
}

// ── The owner's way in ───────────────────────────────────────────────────────

/**
 * The shop's own password form (core `auth/password-hash.ts`) without the shop's key, which this computer does not
 * have, at the cost the smallest capacity can pay at a sign-in. The shop rewrites it with its key at the first one.
 */
export async function temporaryPasswordHash(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await new Promise<Buffer>((done, fail) => pbkdf2(password.normalize("NFKC"), salt, 30_000, 32, "sha256", (error, derived) => (error ? fail(error) : done(derived))));
  return `$sc1$pbkdf2-sha256$i=30000$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

/** The statements that let `email` sign in with `password` and no second step. */
export async function ownerStatements(canonical: string, email: string, password: string): Promise<string[]> {
  const database = new DatabaseSync(canonical, { readOnly: true });
  try {
    const user = database.prepare(`SELECT id FROM "user" WHERE lower(email) = lower(?)`).get(email);
    const known = database.prepare(`SELECT email FROM "user" ORDER BY is_super_admin DESC, email LIMIT 10`).all().map((row) => String(row.email));
    if (!user) throw new Error(`No staff account has the address ${email}. The shop's staff: ${known.join(", ")}.`);
    if (!database.prepare("SELECT 1 FROM account WHERE user_id = ? AND provider_id = 'credential'").get(String(user.id))) throw new Error(`${email} never set a password (an invitation not yet accepted). Name another staff account.`);
    const problem = passwordProblem(password, { email });
    if (problem) throw new Error(`Choose another password for ${email} (${problem}): at least 12 characters, not a common word.`);
    const id = literal(String(user.id));
    const now = Math.floor(Date.now() / 1000);
    return [
      `UPDATE "account" SET "password" = ${literal(await temporaryPasswordHash(password))}, "updated_at" = ${now} WHERE "user_id" = ${id} AND "provider_id" = 'credential'`,
      `DELETE FROM "two_factor" WHERE "user_id" = ${id}`,
      `UPDATE "user" SET "two_factor_enabled" = 0, "two_factor_method" = NULL, "updated_at" = ${now} WHERE "id" = ${id}`,
      `DELETE FROM "session" WHERE "user_id" = ${id}`,
    ];
  } finally {
    database.close();
  }
}

// ── What needs the old shop's keys, and what else the owner does ─────────────

const SEALED = ["enc:*", "v[12]:*", "ps1:*", "gc1:*", '*"enc:*', '*"v2:*', '*"ps1:*'];

/** Rows of each table that match `condition` in any text column. */
function rowsWith(database: DatabaseSync, condition: (column: string) => string): Array<[string, number]> {
  return readApplicationTableNames(database).flatMap((table) => {
    const columns = database.prepare(`PRAGMA table_info(${quote(table)})`).all().filter((column) => /TEXT/i.test(String(column.type))).map((column) => quote(String(column.name)));
    if (columns.length === 0) return [];
    const count = Number(database.prepare(`SELECT count(*) AS n FROM ${quote(table)} WHERE ${columns.map(condition).join(" OR ")}`).get()!.n);
    return count > 0 ? [[table, count] as [string, number]] : [];
  });
}

export function ownerNotes(canonical: string, origins: readonly string[]): string[] {
  const database = new DatabaseSync(canonical, { readOnly: true });
  try {
    const count = (sql: string) => Number(database.prepare(sql).get()!.n);
    const staff = count(`SELECT count(*) AS n FROM account WHERE password GLOB '$sc1$*k=1*'`);
    const twoStep = count("SELECT count(*) AS n FROM two_factor");
    const sealed = rowsWith(database, (column) => `(${SEALED.map((pattern) => `${column} GLOB ${literal(pattern)}`).join(" OR ")})`);
    const waiting = readApplicationTableNames(database).filter((table) => /outbox|deliver/.test(table)
      && database.prepare(`PRAGMA table_info(${quote(table)})`).all().some((column) => column.name === "status"))
      .reduce((sum, table) => sum + count(`SELECT count(*) AS n FROM ${quote(table)} WHERE status = 'pending'`), 0);
    const linked = origins.length === 0 ? [] : rowsWith(database, (column) => `(${origins.map((origin) => `instr(${column}, ${literal(`${origin}/`)}) > 0`).join(" OR ")})`);
    const mail = database.prepare("SELECT value FROM settings WHERE category = 'email' AND key = 'document'").get();
    const sender = mail ? (JSON.parse(String(mail.value)) as { sender?: string }).sender : undefined;
    return [
      "Keys. The old shop sealed these with its own two keys, SCALIUS_SECRET and CREDENTIAL_ENCRYPTION_KEY:",
      `  staff passwords: ${staff}; two-step sign-ins: ${twoStep}; rows with sealed values: ${sealed.map(([table, rows]) => `${table} ${rows}`).join(", ") || "none"}`,
      "  With the old keys on the API Worker (and SCALIUS_SECRET on the storefront too) all of it works as before.",
      "  With new keys: staff passwords and two-step sign-in stop working, saved payment, courier, mail and webhook secrets must be entered again,",
      "  gift card codes can no longer be redeemed, stored licence keys cannot be read, and everyone is signed out.",
      "Sign-in links made by the old host stop working.",
      ...(sender ? [`Mail is sent as ${sender}: set an address your own mail account may send from, or order and password mails fail.`] : []),
      "Addresses. Set the shop's own addresses (the deploy's --api-url and --storefront-url, then Settings), and give the payment and courier companies the new ones for their notices.",
      ...(linked.length > 0 ? [`  ${linked.reduce((sum, [, rows]) => sum + rows, 0)} rows hold addresses on ${origins.join(", ")} (${linked.map(([table]) => table).join(", ")}): they work while that name leads to this shop.`] : []),
      `Scheduled work came along: ${waiting} messages or webhook deliveries are waiting and go out when the new shop's schedule runs. Stop the old shop first, or both send.`,
    ];
  } finally {
    database.close();
  }
}

// ── Files ────────────────────────────────────────────────────────────────────

export interface ExportFile { key: string; size: number; address?: string; part?: number }
export type FilesTo = { folder: string } | { bucket: S3Store } | "none";

const TYPES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", avif: "image/avif", svg: "image/svg+xml",
  mp4: "video/mp4", webm: "video/webm", pdf: "application/pdf", json: "application/json", js: "text/javascript", css: "text/css", html: "text/html", zip: "application/zip", txt: "text/plain",
};

const safeKey = (key: string) => key.length > 0 && !key.startsWith("/") && !key.includes("\\") && !key.includes("\0") && !key.split("/").some((part) => part === ".." || part === "." || part === "");

export async function readFileList(folder: string): Promise<ExportFile[]> {
  const text = await readFile(join(folder, "files.json"), "utf8").catch(() => null);
  if (text === null) return [];
  const files = JSON.parse(text) as ExportFile[];
  const bad = files.find(({ key, size }) => typeof key !== "string" || !safeKey(key) || !Number.isSafeInteger(size) || size < 0);
  if (bad) throw new Error(`files.json names a file this command will not write: ${JSON.stringify(bad.key)}.`);
  // Files the old shop only kept for a day restore nothing.
  return files.filter(({ key }) => !key.startsWith("private/agent-artifacts/"));
}

async function download(url: string, path: string, size: number): Promise<boolean> {
  if (!/^https?:\/\//.test(url)) return false;
  const response = await fetch(url, { signal: AbortSignal.timeout(600_000) }).catch(() => null);
  if (!response?.ok || !response.body) return false;
  await pipeline(Readable.fromWeb(response.body as never), createWriteStream(path, { mode: 0o600 }));
  return (await stat(path)).size === size;
}

/** The file's bytes on this computer: from the export, else from the shop it came from. */
async function fetched(folder: string, file: ExportFile, scratch: string): Promise<string | null> {
  const inside = join(folder, "files", file.key);
  const found = await lstat(inside).catch(() => null);
  if (found?.isFile() && found.size === file.size) return inside;
  if (!file.address) return null;
  if (await download(file.address, scratch, file.size)) return scratch;
  // A public picture is also served on the shop's own name.
  return file.key.startsWith("media/") && await download(new URL(`/${file.key}`, file.address).href, scratch, file.size) ? scratch : null;
}

export async function moveFiles(folder: string, files: readonly ExportFile[], to: Exclude<FilesTo, "none">, types: ReadonlyMap<string, string>, work: string): Promise<{ copied: number; there: number; missing: string[] }> {
  const present = "bucket" in to ? new Map((await to.bucket.list()).map(({ key, size }) => [key, size])) : null;
  const result = { copied: 0, there: 0, missing: [] as string[] };
  const scratch = join(work, "download");
  for (const file of files) {
    const target = "folder" in to ? join(to.folder, file.key) : null;
    if (target ? (await stat(target).catch(() => null))?.size === file.size : present!.get(file.key) === file.size) {
      result.there += 1;
      continue;
    }
    const path = await fetched(folder, file, scratch);
    if (!path) {
      result.missing.push(file.key);
      continue;
    }
    if (target) {
      await mkdir(dirname(target), { recursive: true });
      await pipeline(createReadStream(path), createWriteStream(`${target}.partial`));
      await rename(`${target}.partial`, target);
    } else if ("bucket" in to) {
      const type = types.get(file.key) ?? TYPES[file.key.slice(file.key.lastIndexOf(".") + 1).toLowerCase()] ?? "application/octet-stream";
      await to.bucket.putFile(file.key, path, { "content-type": type, ...(file.key.startsWith("media/") ? { "cache-control": "public, max-age=31536000, immutable" } : {}) });
    }
    result.copied += 1;
  }
  await rm(scratch, { force: true });
  return result;
}

/** The type of each file the database knows, and the files a shop needs that the export does not name. */
export function filesOf(canonical: string, files: readonly ExportFile[]): { types: Map<string, string>; unlisted: string[] } {
  const database = new DatabaseSync(canonical, { readOnly: true });
  try {
    const listed = new Set(files.map(({ key }) => key));
    const types = new Map(database.prepare("SELECT object_key, mime_type FROM media").all().map((row) => [String(row.object_key), String(row.mime_type)]));
    const needed = database.prepare(`SELECT object_key AS key FROM media WHERE status IN ('ready', 'trashed')
      UNION SELECT current_r2_key FROM digital_assets WHERE current_r2_key IS NOT NULL`).all().map((row) => String(row.key));
    return { types, unlisted: needed.filter((key) => !listed.has(key)) };
  } finally {
    database.close();
  }
}

// ── The whole import ─────────────────────────────────────────────────────────

export interface ImportOptions {
  input: string;
  target: Target;
  work: string;
  files?: FilesTo;
  owner?: { email: string; password: string };
  sqliteBinary: string;
  log: (line: string) => void;
}

interface Receipt { copySha256: string; target: string; loadedAt: string; tables: number; rows: number }

/** True when every file the export names arrived. */
export async function importStore(options: ImportOptions): Promise<boolean> {
  const { target, work, log } = options;
  await mkdir(work, { recursive: true, mode: 0o700 });
  const source = await openSource(options.input, work);
  const files = source.folder ? await readFileList(source.folder) : [];
  if (source.absent?.length) log(`not beside the first part: part ${source.absent.join(", part ")}. Download ${source.absent.length > 1 ? "them" : "it"} into the same folder and run this again for those files.`);
  if (files.length > 0 && !options.files) throw new Error(`This export has ${files.length} files (pictures, documents). Say where they go: --files <folder>, --files-bucket, or --no-files.`);
  const copy = await prepareCopy(source, work, options.sqliteBinary, log);
  const rows = Object.values(copy.tally).reduce((sum, table) => sum + table.rows, 0);
  log(`the copy: ${Object.keys(copy.tally).length} tables, ${rows} rows, release ${copy.release}`);
  if (copy.discarded.length > 0) log(`this release no longer has: ${copy.discarded.join(", ")}`);
  // Asked before anything is written: a wrong address or a weak password stops here.
  const owner = options.owner ? await ownerStatements(copy.canonical, options.owner.email, options.owner.password) : null;

  const receiptPath = join(work, "receipt.json");
  const receipt = await readFile(receiptPath, "utf8").then((text) => JSON.parse(text) as Receipt, () => null);
  const sourceSha256 = (await sha256File(source.path)).sha256;
  if (receipt?.copySha256 === sourceSha256 && receipt.target === target.name && await target.holds()) {
    log(`already loaded into ${target.name} on ${receipt.loadedAt}; the database is left as it is`);
  } else {
    log(`loading into ${target.name} ...`);
    await target.load(copy, work, log);
    log("comparing every table ...");
    const loaded = await target.verify(copy, work);
    try {
      const shape = new Map(Object.entries(copy.tally).map(([table, { sums }]) => [table, Object.keys(sums)]));
      const wrong = differences(copy.tally, await tally(loaded.query, shape));
      if (wrong.length > 0) throw new Error(`${target.name} differs from the copy:\n  ${wrong.join("\n  ")}`);
      log(`the same on both sides: ${shape.size} tables, ${rows} rows, every whole-number column's sum`);
      for (const line of await shopNumbers(loaded.query)) log(`  ${line}`);
    } finally {
      await loaded.done();
    }
    await writeFile(receiptPath, JSON.stringify({ copySha256: sourceSha256, target: target.name, loadedAt: new Date().toISOString(), tables: Object.keys(copy.tally).length, rows } satisfies Receipt), { mode: 0o600 });
  }

  if (owner) {
    await target.run(owner);
    log(`${options.owner!.email} signs in with the new password; two-step sign-in is off for this account`);
  }

  let whole = true;
  if (source.folder && options.files && options.files !== "none") {
    const { types, unlisted } = filesOf(copy.canonical, files);
    const moved = await moveFiles(source.folder, files, options.files, types, work);
    log(`files: ${moved.copied} copied, ${moved.there} already there, ${moved.missing.length} missing`);
    const inPart = new Map(files.filter(({ part }) => part && source.absent?.includes(part)).map(({ key, part }) => [key, ` (in part ${part})`]));
    for (const key of moved.missing) log(`  missing: ${key}${inPart.get(key) ?? ""}`);
    for (const key of unlisted) log(`  the shop names a file the export does not list: ${key}`);
    whole = moved.missing.length === 0 && unlisted.length === 0;
  } else if (!source.folder) {
    log("files: a database copy holds none. Keep the shop's bucket, or copy it to the new one (MEDIA_S3 tools, rclone).");
  }

  const origins = [...new Set(files.flatMap(({ address }) => (address ? [new URL(address).origin] : [])))];
  log("");
  log("What you do now:");
  for (const line of [...ownerNotes(copy.canonical, origins), "Database.", ...target.next.map((step) => `  ${step}`)]) log(line);
  if (!options.owner) {
    const database = new DatabaseSync(copy.canonical, { readOnly: true });
    const first = database.prepare(`SELECT email FROM "user" ORDER BY is_super_admin DESC, email LIMIT 1`).get();
    database.close();
    if (first) log(`Sign in: without the old keys, run this again with --owner ${first.email} to set a new password.`);
  }

  // The working files hold the shop's customers in the clear.
  if (whole) {
    for (const name of ["canonical.sqlite3", "copy.json", "postgres-checkpoint.json", "retired.sqlite3", "export", "d1-sql"]) await rm(join(work, name), { recursive: true, force: true });
  } else log(`The working folder ${work} holds the shop's data; it is kept so that running this again can fetch the missing files.`);
  return whole;
}

// ── The command ──────────────────────────────────────────────────────────────

const USAGE = "Usage: pnpm store:import <export.tar | folder | dump.sql | shop.sqlite> --to d1|turso|postgres [--database <name> | --state <folder> | --file <file>] [--files <folder> | --files-bucket | --no-files] [--owner <email>] [--work <folder>] [--account <id>] [--wrangler-config <file>]";
const VALUES = ["--to", "--database", "--state", "--file", "--files", "--owner", "--work", "--account", "--wrangler-config"];
const FLAGS = ["--files-bucket", "--no-files"];

export function parseImportArguments(argv: readonly string[]): { input: string; values: Map<string, string>; flags: Set<string> } {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  const inputs: string[] = [];
  const given = argv.flatMap((argument) => (/^--[a-z-]+=/.test(argument) ? [argument.slice(0, argument.indexOf("=")), argument.slice(argument.indexOf("=") + 1)] : [argument]));
  for (let index = 0; index < given.length; index += 1) {
    const argument = given[index]!;
    if (argument === "--") continue;
    if (values.has(argument) || flags.has(argument)) throw new Error(`${argument} is given twice.\n${USAGE}`);
    if (FLAGS.includes(argument)) flags.add(argument);
    else if (VALUES.includes(argument) && given[index + 1] && !given[index + 1]!.startsWith("--")) values.set(argument, given[++index]!);
    else if (!argument.startsWith("--")) inputs.push(argument);
    else throw new Error(`${JSON.stringify(argument)} is unknown or lacks its value.\n${USAGE}`);
  }
  if (inputs.length !== 1) throw new Error(`Name one copy of a shop.\n${USAGE}`);
  const to = values.get("--to");
  if (to !== "d1" && to !== "turso" && to !== "postgres") throw new Error(`--to is d1, turso or postgres.\n${USAGE}`);
  if ((values.has("--database") || values.has("--state")) && to !== "d1") throw new Error("--database and --state belong to --to d1.");
  if (values.has("--file") && to !== "turso") throw new Error("--file belongs to --to turso.");
  if (["--files", "--files-bucket", "--no-files"].filter((name) => values.has(name) || flags.has(name)).length > 1) throw new Error("Give one of --files, --files-bucket and --no-files.");
  return { input: inputs[0]!, values, flags };
}

export async function main(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const secrets = [env.POSTGRES_DATABASE_URL, env.TURSO_AUTH_TOKEN, env.STORE_OWNER_PASSWORD].flatMap((value) => (value && value.length > 3 ? [value] : []));
  try {
    const { input, values, flags } = parseImportArguments(argv);
    const from = env.INIT_CWD ?? process.cwd();
    const at = (name: string) => (values.has(name) ? resolve(from, values.get(name)!) : undefined);
    const sqliteBinary = env.SQLITE3_BIN?.trim() || "sqlite3";
    if (values.has("--account")) process.env.CLOUDFLARE_ACCOUNT_ID = values.get("--account")!;
    const to = values.get("--to")!;
    let target: Target;
    if (to === "postgres") {
      const url = env.POSTGRES_DATABASE_URL?.trim();
      if (!url) throw new Error("POSTGRES_DATABASE_URL is missing: put the address of the new, empty database into this shell (the direct one, not a pooler's).");
      target = postgresTarget(url);
    } else if (to === "turso" && values.has("--file")) {
      target = tursoFileTarget(at("--file")!);
    } else if (to === "turso") {
      const [url, token] = [env.TURSO_DATABASE_URL?.trim(), env.TURSO_AUTH_TOKEN?.trim()];
      if (!url || !token) throw new Error("TURSO_DATABASE_URL and TURSO_AUTH_TOKEN of a new, empty database are missing (or write a file: --file).");
      target = tursoTarget(url, token);
    } else {
      const state = at("--state");
      const database = values.get("--database") ?? (state ? "DB" : undefined);
      if (!database) throw new Error("--to d1 needs --database <the new database's name>, or --state <folder> for the local one.");
      target = d1Target({ database, state, wranglerConfig: at("--wrangler-config"), sqliteBinary });
    }
    const media = flags.has("--files-bucket") ? s3FromEnvironment("MEDIA", env) : null;
    if (flags.has("--files-bucket") && !media) throw new Error("--files-bucket needs MEDIA_S3_URL and its keys.");
    const files: FilesTo | undefined = media ? { bucket: media } : values.has("--files") ? { folder: at("--files")! } : flags.has("--no-files") ? "none" : undefined;
    let owner: ImportOptions["owner"];
    if (values.has("--owner")) {
      const email = values.get("--owner")!;
      const password = env.STORE_OWNER_PASSWORD ?? await readHiddenLine(`New password for ${email} (12 characters or more): `);
      secrets.push(password);
      owner = { email, password };
    }
    const resolved = resolve(from, input);
    // Whichever part is named, it is the same copy.
    const work = at("--work") ?? join(homedir(), ".scalius", "store-imports", createHash("sha256").update(JSON.stringify([resolved.replace(PART, "-part-1-of-$2$3"), target.name])).digest("hex").slice(0, 16));
    return await importStore({ input: resolved, target, work, files, owner, sqliteBinary, log: (line) => console.log(line) }) ? 0 : 2;
  } catch (error) {
    let message = error instanceof Error ? error.message : String(error);
    for (const secret of secrets) message = message.replaceAll(secret, "***");
    process.stderr.write(`${message}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
