/**
 * Moves a store from D1 to PostgreSQL: check, close, copy, compare, switch, open.
 * The command is store-move-cloudflare.ts; the guide is docs/DATABASE-PORTABILITY.md.
 *
 * Where a move stands is read from what is true, never from a file beside it:
 *   - the API says which database serves (`/meta`) and whether the store is closed;
 *   - D1 refuses every write through one trigger per table and kind of write, whose names carry the move's id;
 *   - PostgreSQL holds one row with the same id, the receipts of the copied tables, and `opened_at`.
 *
 * `opened_at` is written before the store opens on PostgreSQL. Until then no order can be there and every
 * failure goes back to D1; from then on a move only goes forward.
 */
import { existsSync, statSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rename, rm, statfs, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";

import pg from "pg";

import { assertDatabaseSchemaCompatible, CURRENT_DATABASE_SCHEMA } from "../src/schema-contract";
import {
  POSTGRES_MIGRATION_CONTROL_SCHEMA,
  POSTGRES_MIGRATION_STATE_REGCLASS,
  postgresMigrationControlTable,
} from "../src/postgres-migration-control";
import { migrateSqliteToPostgres, readSourceTables, type SourceTable } from "./migrate-sqlite-to-postgres";
import { isProviderDerivedSourceTable, isRetiredSourceTable, legacyProjection } from "./normalize-d1-export-core";
import { compileCanonicalPostgresSchema } from "./postgres-schema";
import { createProviderSchemaDatabase, dropTriggers, loadSqliteSqlFile, readApplicationTableNames, readFinalTriggerDefinitions } from "./sqlite-provider-schema";

export const STORE_MOVE_VERSION = "scalius-store-move/v1";
const OLDEST_POSTGRES = 150_000;
const FENCE = "scalius_move_";
const MOVE_TABLE = postgresMigrationControlTable("store_move");
const LOCK_KEY = "hashtextextended('scalius-store-move:' || current_database(), 0)";
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export type Row = Record<string, unknown>;

/** The store as it runs now: its D1 database and its API. The Cloudflare one is store-move-cloudflare.ts. */
export interface StoreHost {
  /** One line naming the store's database, for people. */
  readonly source: string;
  /** What this machine or the store lacks for a move; empty when nothing. */
  problems(): Promise<string[]>;
  /** Rows of each read, in order, from D1's primary. */
  query(statements: readonly string[]): Promise<Row[][]>;
  /** D1's size in bytes. */
  bytes(): Promise<number>;
  /** Runs a file of SQL on D1, all of it or none. */
  applyFile(path: string): Promise<void>;
  /** Writes these tables, rows included, as SQL. */
  exportTables(tables: readonly string[], path: string): Promise<void>;
  /** The database the API uses, null when it did not answer. */
  provider(): Promise<string | null>;
  /** Whether the API refuses every request because the store is closed; null when it did not answer. */
  closed(): Promise<boolean | null>;
  /** Whether the API calls itself ready on the database it uses. */
  ready(): Promise<boolean>;
  /** `true` refuses every request, `false` serves again. */
  setClosed(closed: boolean): Promise<void>;
  /** Points the API at PostgreSQL, or back at D1 (null). It serves nobody meanwhile. */
  setPostgres(databaseUrl: string | null): Promise<void>;
  /** Milliseconds of the reads a shop does most, by name; empty when they cannot be made. */
  timeReads(): Promise<Record<string, number>>;
}

export type MoveStep = "check" | "close" | "copy" | "compare" | "switch" | "open";
export type MoveEvent =
  | { type: "step"; step: MoveStep; state: "begin" | "end"; milliseconds?: number }
  | { type: "part"; part: string; state: "begin" | "end"; milliseconds?: number }
  | { type: "progress"; rows: number; of: number }
  | { type: "back"; reason: string };

export interface MoveNumbers {
  orders: number;
  /** Confirmed payments, a sum in minor units for each currency. */
  payments: Array<{ currency: string; count: number; amountMinor: number }>;
  itemsInStock: number;
  customers: number;
}

const NUMBERS_SQL = [
  "SELECT count(*) AS n FROM orders",
  "SELECT currency, count(*) AS n, sum(amount_minor) AS amount FROM order_payments WHERE status = 'confirmed' GROUP BY currency ORDER BY currency",
  "SELECT coalesce(sum(on_hand), 0) AS n FROM inventory_levels",
  "SELECT count(*) AS n FROM customers",
] as const;

function toNumbers(answers: readonly Row[][]): MoveNumbers {
  return {
    orders: Number(answers[0]![0]!.n),
    payments: answers[1]!.map((row) => ({ currency: String(row.currency), count: Number(row.n), amountMinor: Number(row.amount) })),
    itemsInStock: Number(answers[2]![0]!.n),
    customers: Number(answers[3]![0]!.n),
  };
}

export interface MovePlan {
  version: typeof STORE_MOVE_VERSION;
  source: string;
  target: { host: string; database: string; serverVersion: string | null };
  /** Empty: the store can move. */
  problems: string[];
  notes: string[];
  tables: number;
  rows: number;
  bytes: number;
  /** What PostgreSQL will need for the same rows. */
  targetBytes: number;
  diskBytes: number;
  numbers: MoveNumbers | null;
  /** The store's closed time by part, in seconds. */
  closedSeconds: Record<string, number>;
  reads: Record<string, number>;
}

export interface MoveReceipt {
  version: typeof STORE_MOVE_VERSION;
  id: string;
  source: string;
  target: { host: string; database: string };
  closedAt: string;
  /** Null until the store was seen open. */
  openedAt: string | null;
  tables: Array<{ name: string; rows: number; sha256: string }>;
  rows: number;
  bytes: { d1: number; copy: number; postgres: number };
  before: MoveNumbers;
  after: MoveNumbers;
  milliseconds: Record<string, number>;
  reads: { before: Record<string, number>; after: Record<string, number> };
  warnings: string[];
}

export interface MoveOptions {
  databaseUrl: string;
  /** Holds the copy of the store while it moves, and the receipt afterwards. Losing it costs time, never the move. */
  stateDir: string;
  sqliteBinary?: string;
  onEvent?: (event: MoveEvent) => void;
  /** Ends the copy early: the store goes back to D1. */
  signal?: AbortSignal;
  /** How long the API must be seen refusing before D1 is closed, and how often it is asked. */
  holdMs?: number;
  intervalMs?: number;
  waitMs?: number;
}

/** Where the shop is when a move stops. */
export type ShopState = "open-on-d1" | "closed" | "open-on-postgres" | "unknown";
export class StoreMoveError extends Error {
  constructor(message: string, readonly shop: ShopState) {
    super(message);
    this.name = "StoreMoveError";
  }
}

// ── The close inside D1 ──────────────────────────────────────────────────────

const EVENTS = ["INSERT", "UPDATE", "DELETE"] as const;
const FENCE_NAME = /^scalius_move_([a-f0-9]{12})_(.+)_(insert|update|delete)$/;

export const closingTriggers = (id: string, tables: readonly string[]) => tables.flatMap((table) => EVENTS.map((event) =>
  `CREATE TRIGGER IF NOT EXISTS ${quote(`${FENCE}${id}_${table}_${event.toLowerCase()}`)} BEFORE ${event} ON ${quote(table)} BEGIN SELECT RAISE(ABORT, 'database_migration_in_progress'); END;`));

export interface Fence { id: string | null; names: string[] }

/** The move whose triggers cover every table and kind of write; `id` is null when any is missing. */
export function readFence(triggers: readonly string[], tables: readonly string[]): Fence {
  const names = triggers.filter((name) => FENCE_NAME.test(name));
  const ids = new Set(names.map((name) => FENCE_NAME.exec(name)![1]!));
  const present = new Set(names);
  const whole = [...ids].find((id) => tables.every((table) => EVENTS.every((event) => present.has(`${FENCE}${id}_${table}_${event.toLowerCase()}`))));
  return { id: whole ?? null, names };
}

// ── What is true now ─────────────────────────────────────────────────────────

interface MoveRow { id: string; source: string; closedAt: string | null; openedAt: string | null }
interface TargetFacts { tables: number; controlled: boolean; phase: string | null; move: MoveRow | null }

export interface MoveFacts {
  provider: string | null;
  closed: boolean | null;
  fence: Fence;
  /** Tables D1 closes: every one but its own bookkeeping and search tables. */
  tables: string[];
  target: TargetFacts;
}

async function readTarget(client: pg.Client): Promise<TargetFacts> {
  const { rows: [facts] } = await client.query(`
    SELECT (SELECT count(*)::int FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p', 'v', 'm', 'f')) AS tables,
      to_regclass($1) IS NOT NULL AS controlled, to_regclass($2) IS NOT NULL AS moved`,
  [POSTGRES_MIGRATION_STATE_REGCLASS, `${POSTGRES_MIGRATION_CONTROL_SCHEMA}.store_move`]);
  const phase = facts.controlled ? (await client.query(`SELECT phase FROM ${postgresMigrationControlTable("sqlite_to_postgres_state")}`)).rows[0]?.phase : null;
  const move = facts.moved ? (await client.query(`SELECT id, source, closed_at, opened_at FROM ${MOVE_TABLE}`)).rows[0] : null;
  const iso = (value: unknown) => (value instanceof Date ? value.toISOString() : null);
  return {
    tables: facts.tables,
    controlled: facts.controlled,
    phase: phase ?? null,
    move: move ? { id: move.id, source: move.source, closedAt: iso(move.closed_at), openedAt: iso(move.opened_at) } : null,
  };
}

const SCHEMA_SQL = "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY rowid";
const TRIGGER_NAMES_SQL = `SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name GLOB '${FENCE}*'`;
const TABLE_NAMES_SQL = "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name";

const storeTables = (names: readonly string[]) => names.filter((name) => !isProviderDerivedSourceTable(name));

async function readFacts(host: StoreHost, client: pg.Client): Promise<MoveFacts> {
  const [provider, closed, [names, triggers], target] = await Promise.all([
    host.provider(), host.closed(), host.query([TABLE_NAMES_SQL, TRIGGER_NAMES_SQL]), readTarget(client),
  ]);
  const tables = storeTables(names!.map((row) => String(row.name)));
  return { provider, closed, tables, fence: readFence(triggers!.map((row) => String(row.name)), tables), target };
}

// ── The check: everything that would stop the copy, found while the store sells ──

function ledgerProblem(applied: readonly Row[]): string | null {
  try {
    assertDatabaseSchemaCompatible(applied as unknown as Parameters<typeof assertDatabaseSchemaCompatible>[0]);
    return null;
  } catch {
    return `The store's database is not at this release's schema (${CURRENT_DATABASE_SCHEMA.name}). Deploy this release first.`;
  }
}

/** The store's tables, empty, on this machine: their shape can then be asked without D1. */
function emptyCopy(schema: readonly Row[]): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  for (const { type, name, sql } of schema) if (type === "table" && !isProviderDerivedSourceTable(String(name))) database.exec(String(sql));
  return database;
}

function shapeProblems(store: DatabaseSync, canonical: DatabaseSync): string[] {
  const known = readApplicationTableNames(canonical);
  const present = new Set(readApplicationTableNames(store));
  const columns = (from: DatabaseSync, table: string) => from.prepare(`PRAGMA table_info(${quote(table)})`).all().map((column) => String(column.name)).sort().join(", ");
  return [
    ...known.flatMap((table) => (!present.has(table) ? [`The table ${table} is missing.`]
      : columns(store, table) !== columns(canonical, table) ? [`The columns of ${table} are not this release's.`] : [])),
    ...[...present].filter((table) => !known.includes(table) && !isRetiredSourceTable(table))
      .map((table) => `The table ${table} is not one of this release's, so its rows would stay behind.`),
  ];
}

/** The condition a value of this column breaks when PostgreSQL cannot store it as it is, and what to call it. */
function valueRule(table: SourceTable, column: SourceTable["columns"][number]): [condition: string, words: string] {
  const name = quote(column.name);
  if (column.type === "text") return [`typeof(${name}) = 'blob' OR instr(${name}, char(0)) > 0`, "a NUL byte or binary data in text"];
  if (column.type === "real") return [`typeof(${name}) NOT IN ('real', 'null') OR abs(${name}) = 9e999`, "something else than a finite number"];
  // Old text timestamps become numbers in the copy (`legacyProjection`).
  const value = legacyProjection(table.name, column.name) ?? name;
  return [`typeof(${value}) NOT IN ('integer', 'null') OR (${name} IS NOT NULL AND ${value} IS NULL)`, "something else than a whole number"];
}

/** D1 answers one caller at a time and a buyer waits behind a long read: small tables together, a large one alone. */
function inShortReads<T extends { sql: string; rows: number }>(reads: readonly T[]): T[][] {
  const groups: T[][] = [];
  let rows = 0;
  let length = 0;
  for (const read of reads) {
    if (groups.length === 0 || rows + read.rows > 20_000 || length + read.sql.length > 50_000) {
      groups.push([]);
      rows = length = 0;
    }
    groups.at(-1)!.push(read);
    rows += read.rows;
    length += read.sql.length;
  }
  return groups;
}

async function valueProblems(host: StoreHost, tables: readonly SourceTable[], rows: ReadonlyMap<string, number>): Promise<string[]> {
  // D1 answers at most 100 columns.
  const reads = tables.filter((table) => rows.get(table.name)! > 0).flatMap((table) => {
    const rules = table.columns.map((column) => ({ column: column.name, rule: valueRule(table, column) }));
    return Array.from({ length: Math.ceil(rules.length / 90) }, (_, page) => rules.slice(page * 90, page * 90 + 90)).map((part) => ({
      table, part, rows: rows.get(table.name)!,
      sql: `SELECT ${part.map(({ rule }, index) => `sum(${rule[0]}) AS c${index}`).join(", ")} FROM ${quote(table.name)}`,
    }));
  });
  const problems: string[] = [];
  for (const group of inShortReads(reads)) {
    const answers = await host.query(group.map(({ sql }) => sql));
    for (const [position, { table, part }] of group.entries()) {
      for (const [index, { column, rule: [condition, words] }] of part.entries()) {
        const count = Number(answers[position]![0]![`c${index}`] ?? 0);
        if (count === 0) continue;
        const [[key]] = await host.query([`SELECT ${table.primaryKey.map(quote).join(", ")} FROM ${quote(table.name)} WHERE ${condition} LIMIT 1`]) as [Row[]];
        problems.push(`${table.name}.${column} holds ${words} in ${count} row${count === 1 ? "" : "s"}, first ${Object.values(key!).join(" / ")}.`);
      }
    }
  }
  return problems;
}

async function countRows(host: StoreHost, tables: readonly string[]): Promise<Map<string, number>> {
  const pages = Array.from({ length: Math.ceil(tables.length / 50) }, (_, page) => tables.slice(page * 50, page * 50 + 50));
  const counts = new Map<string, number>();
  for (const page of pages) {
    const [[row]] = await host.query([`SELECT ${page.map((table, index) => `(SELECT count(*) FROM ${quote(table)}) AS c${index}`).join(", ")}`]) as [Row[]];
    page.forEach((table, index) => counts.set(table, Number(row![`c${index}`])));
  }
  return counts;
}

/** Megabytes a second to PostgreSQL and back, measured with a value it returns and stores nowhere. */
async function measureLine(client: pg.Client): Promise<number> {
  const megabytes = 4;
  await client.query("SELECT 1");
  const value = randomBytes(megabytes * 500_000).toString("hex");
  const started = performance.now();
  await client.query("SELECT $1::text AS echo", [value]);
  return (2 * megabytes) / ((performance.now() - started) / 1_000);
}

/**
 * Seconds of each part while the store is closed. The rates are measured (docs/DATABASE-PORTABILITY.md, "How long");
 * D1's export and the time a new API version takes to serve everywhere are assumed.
 */
export function estimateClosedSeconds(size: { rows: number; bytes: number; megabytesPerSecond: number; holdMs?: number }): Record<string, number> {
  const megabytes = size.bytes / 1e6;
  // The rows alone, without D1's indexes, cross the line once each way.
  const line = (0.62 * megabytes) / size.megabytesPerSecond;
  const parts = {
    "closing the shop": 20 + (size.holdMs ?? 60_000) / 1_000,
    "taking the copy from D1": 10 + megabytes / 10 + megabytes / 20,
    "writing it to PostgreSQL": 10 + size.rows / 25_000 + megabytes / 25 + line,
    "comparing every row": 5 + size.rows / 40_000 + line,
    "opening on PostgreSQL": 40,
  };
  return Object.fromEntries(Object.entries(parts).map(([part, seconds]) => [part, Math.ceil(seconds)]));
}

async function targetProblems(client: pg.Client, target: TargetFacts): Promise<{ problems: string[]; serverVersion: string }> {
  const { rows: [facts] } = await client.query(`
    SELECT current_setting('server_version_num')::int AS version, current_setting('server_version') AS words, current_setting('server_encoding') AS encoding,
      has_database_privilege(current_database(), 'CREATE') AS may_create, has_schema_privilege('public', 'CREATE') AS may_fill`);
  return {
    serverVersion: String(facts.words),
    problems: [
      ...(facts.version < OLDEST_POSTGRES ? ["PostgreSQL 15 or newer is needed."] : []),
      ...(facts.encoding === "UTF8" ? [] : [`The new database's encoding is ${facts.encoding}, not UTF8.`]),
      ...(facts.may_create && facts.may_fill ? [] : ["The new database's user may not create tables in it: use the user that owns the database."]),
      ...(target.move === null && (target.controlled || target.tables > 0) ? ["The new database is not empty. Give an empty one."] : []),
    ],
  };
}

function connect(databaseUrl: string): pg.Client {
  let url: URL;
  try { url = new URL(databaseUrl); } catch { throw new Error("POSTGRES_DATABASE_URL is not a database address (postgresql://user:password@host/database)."); }
  if (!/^postgres(ql)?:$/.test(url.protocol) || url.pathname.length < 2) throw new Error("POSTGRES_DATABASE_URL is not a database address (postgresql://user:password@host/database).");
  return new pg.Client({ connectionString: databaseUrl, application_name: "scalius-store-move", keepAlive: true, connectionTimeoutMillis: 30_000 });
}

export async function withTarget<T>(databaseUrl: string, run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = connect(databaseUrl);
  // A connection the server ends would otherwise end this process; the next query says so instead.
  client.on("error", () => undefined);
  try {
    await client.connect();
  } catch (error) {
    throw new Error(`The new database did not answer: ${errorText(error)}`);
  }
  try {
    return await run(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

const targetName = (databaseUrl: string) => {
  const url = new URL(databaseUrl);
  return { host: url.hostname, database: decodeURIComponent(url.pathname.slice(1)) };
};

/** Reads both sides and says what a move will take and what would stop it. Changes nothing anywhere. */
export async function planMove(host: StoreHost, options: MoveOptions): Promise<MovePlan> {
  return withTarget(options.databaseUrl, async (client) => plan(host, options, client, await readFacts(host, client)));
}

async function plan(host: StoreHost, options: MoveOptions, client: pg.Client, facts: MoveFacts): Promise<MovePlan> {
  const problems = [...await host.problems()];
  if (facts.provider === null || facts.closed === null) problems.push("The store's API did not answer. Check --api-url.");
  else if (facts.provider !== "d1") problems.push(`The store's API runs on ${facts.provider}, not on D1.`);
  else if (!await host.ready()) problems.push("The store's API does not call itself ready. Run pnpm ops:check and repair that first.");
  const { problems: wrongTarget, serverVersion } = await targetProblems(client, facts.target);
  problems.push(...wrongTarget);
  const [schema, applied] = await host.query([SCHEMA_SQL, "SELECT version, name, source_sha256 AS sourceSha256 FROM scalius_schema_migrations ORDER BY version"]) as [Row[], Row[]];
  const ledger = ledgerProblem(applied);
  if (ledger) problems.push(ledger);
  const canonical = await createProviderSchemaDatabase("d1");
  const store = emptyCopy(schema);
  try {
    if (!ledger) problems.push(...shapeProblems(store, canonical));
    const rows = await countRows(host, facts.tables);
    const notes = facts.tables.filter((table) => isRetiredSourceTable(table) && rows.get(table)! > 0)
      .map((table) => `The table ${table} belongs to a feature that is gone. Its ${rows.get(table)} rows stay in the old D1 database.`);
    const tables = ledger || problems.some((problem) => problem.startsWith("The table") || problem.startsWith("The columns")) ? [] : readSourceTables(store, readApplicationTableNames(canonical));
    problems.push(...await valueProblems(host, tables, rows));
    for (const group of inShortReads(tables.filter((table) => rows.get(table.name)! > 0).map((table) => ({ table, rows: rows.get(table.name)!, sql: `PRAGMA foreign_key_check(${quote(table.name)})` })))) {
      const answers = await host.query(group.map(({ sql }) => sql));
      group.forEach(({ table }, index) => {
        if (answers[index]!.length > 0) problems.push(`${answers[index]!.length} rows of ${table.name} point at a row that does not exist.`);
      });
    }
    const bytes = await host.bytes();
    const total = [...rows.values()].reduce((sum, count) => sum + count, 0);
    // The SQL file, the copy made from it, and room to work in.
    const diskBytes = Math.ceil(bytes * 2.5 + 200e6);
    const disk = await statfs(existingParent(options.stateDir));
    if (disk.bavail * disk.bsize < diskBytes) problems.push(`This computer needs ${megabytes(diskBytes)} free at ${options.stateDir}.`);
    return {
      version: STORE_MOVE_VERSION, source: host.source, target: { ...targetName(options.databaseUrl), serverVersion }, problems, notes,
      tables: tables.length, rows: total, bytes, targetBytes: Math.ceil(bytes * 1.9 + 20e6), diskBytes,
      numbers: tables.length > 0 ? toNumbers(await host.query(NUMBERS_SQL)) : null,
      closedSeconds: estimateClosedSeconds({ rows: total, bytes, megabytesPerSecond: await measureLine(client), holdMs: options.holdMs }),
      reads: await host.timeReads(),
    };
  } finally {
    canonical.close();
    store.close();
  }
}

const megabytes = (bytes: number) => `${Math.max(1, Math.round(bytes / 1e6)).toLocaleString("en")} MB`;
const existingParent = (path: string): string => (existsSync(path) ? path : existingParent(dirname(path)));

// ── The copy ─────────────────────────────────────────────────────────────────

/** The closed store as one SQLite file in the shape PostgreSQL's tables have. */
async function takeCopy(host: StoreHost, tables: readonly string[], file: string, sqliteBinary: string, timed: Timed): Promise<void> {
  const moved = tables.filter((table) => !isRetiredSourceTable(table));
  const sql = `${file}.sql`;
  const partial = `${file}.partial`;
  for (const left of [sql, partial, `${partial}-journal`]) await rm(left, { force: true });
  await timed("export from D1", () => host.exportTables(moved, sql));
  await chmod(sql, 0o600);
  await timed("read the export", async () => {
    await writeFile(partial, "", { mode: 0o600 });
    await loadSqliteSqlFile(sqliteBinary, partial, sql);
    await rm(sql);
    const [schema] = await host.query([SCHEMA_SQL]) as [Row[]];
    const copy = new DatabaseSync(partial);
    try {
      copy.exec("PRAGMA synchronous = OFF; PRAGMA foreign_keys = OFF");
      dropTriggers(copy, readFinalTriggerDefinitions(copy));
      copy.exec("BEGIN");
      const indexes = new Set(copy.prepare("SELECT name FROM sqlite_schema WHERE type = 'index'").all().map((row) => String(row.name)));
      // A foreign key may point at a unique index, and the export brings no index.
      for (const { type, name, tbl_name: table, sql: definition } of schema) {
        if (type === "index" && moved.includes(String(table)) && !indexes.has(String(name)) && /^\s*CREATE\s+UNIQUE\b/i.test(String(definition))) copy.exec(String(definition));
      }
      for (const table of moved) {
        for (const column of copy.prepare(`PRAGMA table_info(${quote(table)})`).all().map(({ name }) => String(name))) {
          const value = legacyProjection(table, column);
          if (value) copy.exec(`UPDATE ${quote(table)} SET ${quote(column)} = ${value} WHERE ${quote(column)} IS NOT (${value})`);
        }
      }
      copy.exec("COMMIT");
    } finally {
      copy.close();
    }
  });
  await rename(partial, file);
}

function readCopy<T>(file: string, read: (copy: DatabaseSync) => T): T {
  const copy = new DatabaseSync(file, { readOnly: true });
  try { return read(copy); } finally { copy.close(); }
}

/** Empties a database that only an unfinished move filled (it never served), and begins the move `id` in it. */
async function beginOnTarget(client: pg.Client, id: string, source: string, closedAt: string | null = null): Promise<void> {
  const { move } = await readTarget(client);
  if (move?.openedAt) throw new Error("This PostgreSQL database already serves a store.");
  await client.query("BEGIN");
  try {
    if (move) {
      await client.query(`DROP SCHEMA public CASCADE; DROP SCHEMA IF EXISTS scalius_compat CASCADE; DROP SCHEMA ${quote(POSTGRES_MIGRATION_CONTROL_SCHEMA)} CASCADE;
        CREATE SCHEMA public; GRANT USAGE ON SCHEMA public TO PUBLIC`);
    }
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${quote(POSTGRES_MIGRATION_CONTROL_SCHEMA)};
      REVOKE ALL ON SCHEMA ${quote(POSTGRES_MIGRATION_CONTROL_SCHEMA)} FROM PUBLIC;
      CREATE TABLE ${MOVE_TABLE} (singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton), id text NOT NULL, source text NOT NULL,
        began_at timestamptz NOT NULL DEFAULT statement_timestamp(), closed_at timestamptz, opened_at timestamptz)`);
    await client.query(`INSERT INTO ${MOVE_TABLE} (id, source, closed_at) VALUES ($1, $2, $3)`, [id, source, closedAt]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

// ── The move ─────────────────────────────────────────────────────────────────

type Timed = <T>(part: string, run: () => Promise<T>) => Promise<T>;

const sleep = (milliseconds: number) => new Promise<void>((done) => setTimeout(done, milliseconds));

/** Waits until `seen` answers true for `holdMs` without a break; throws after `waitMs` more. */
async function untilSeen(seen: () => Promise<boolean>, what: string, { holdMs, intervalMs, waitMs }: { holdMs: number; intervalMs: number; waitMs: number }): Promise<void> {
  const started = performance.now();
  let since: number | null = null;
  for (let answers = 0; ;) {
    const yes = await seen().catch(() => false);
    const now = performance.now();
    if (yes) {
      since ??= now;
      answers += 1;
      if (now - since >= holdMs && answers >= 3) return;
    } else {
      since = null;
      answers = 0;
    }
    if (now - started > waitMs + holdMs) throw new Error(`${what} was not seen within ${Math.round((waitMs + holdMs) / 1_000)} s.`);
    await sleep(intervalMs);
  }
}

/** One move at a time on a target: the lock is the connection's, so a killed process holds none. */
async function locked<T>(databaseUrl: string, run: (client: pg.Client) => Promise<T>): Promise<T> {
  return withTarget(databaseUrl, async (client) => {
    if (!(await client.query(`SELECT pg_try_advisory_lock(${LOCK_KEY}) AS held`)).rows[0].held) {
      throw new StoreMoveError("Another store:move works on this PostgreSQL database. Wait for it to end.", "unknown");
    }
    // Long parts leave this connection idle; a server that sleeps would drop it and the lock.
    const awake = setInterval(() => { client.query("SELECT 1").catch(() => undefined); }, 30_000);
    try {
      return await run(client);
    } finally {
      clearInterval(awake);
    }
  });
}

const settings = (options: MoveOptions) => ({ holdMs: options.holdMs ?? 60_000, intervalMs: options.intervalMs ?? 3_000, waitMs: options.waitMs ?? 120_000 });
const served = (options: MoveOptions) => ({ ...settings(options), holdMs: settings(options).intervalMs * 3 });

/** D1 serves again. Every step may be repeated; the store opens last. */
async function goBack(host: StoreHost, options: MoveOptions): Promise<void> {
  // Asked even when the API names D1: a switch whose answer was lost may still arrive on another machine of it.
  if (await host.provider() !== "d1" || await host.closed() !== false) await host.setPostgres(null);
  await untilSeen(async () => await host.provider() === "d1", "The API on D1", served(options));
  const [triggers] = await host.query([TRIGGER_NAMES_SQL]) as [Row[]];
  if (triggers.length > 0) await applySql(host, options, "open", triggers.map(({ name }) => `DROP TRIGGER IF EXISTS ${quote(String(name))};`));
  if (await host.closed() !== false) await host.setClosed(false);
  await untilSeen(async () => await host.closed() === false, "The open store", served(options));
}

async function applySql(host: StoreHost, options: MoveOptions, name: string, statements: readonly string[]): Promise<void> {
  const file = join(options.stateDir, `${name}.sql`);
  // Cloudflare knows a file it has run by its content and may not run it a second time.
  await writeFile(file, `-- ${randomBytes(8).toString("hex")}\n${statements.join("\n")}\n`, { mode: 0o600 });
  await host.applyFile(file);
  await rm(file);
}

/** Forward only: the store may already have sold on PostgreSQL. */
async function finishOpen(host: StoreHost, options: MoveOptions): Promise<void> {
  try {
    if (await host.closed() !== false) await host.setClosed(false);
    await untilSeen(async () => await host.closed() === false && await host.provider() === "postgres", "The open store on PostgreSQL", served(options));
  } catch (error) {
    throw new StoreMoveError(`PostgreSQL holds the store, whole and proven, but it did not open: ${errorText(error)}\nRun the same command again. It only opens the store now; D1 is out of use.`, "closed");
  }
}

/**
 * Moves the store. A failure before the opening opens the shop on D1 again and throws; a process that dies leaves
 * it closed, and the next call reads where it was and goes on. Null: the store had moved already, and the receipt
 * is on another computer.
 */
export async function moveStore(host: StoreHost, options: MoveOptions): Promise<MoveReceipt | null> {
  const emit = options.onEvent ?? (() => undefined);
  const milliseconds: Record<string, number> = {};
  let current: { step: MoveStep; started: number } | null = null;
  /** Ends the step before and begins `step`; null ends the last. */
  const enter = (step: MoveStep | null) => {
    if (current) {
      const took = Math.round(performance.now() - current.started);
      milliseconds[current.step] = took;
      emit({ type: "step", step: current.step, state: "end", milliseconds: took });
    }
    current = step ? { step, started: performance.now() } : null;
    if (step) emit({ type: "step", step, state: "begin" });
  };
  const onPart = (part: string, took?: number) => {
    options.signal?.throwIfAborted();
    if (took === undefined) return emit({ type: "part", part, state: "begin" });
    milliseconds[part] = (milliseconds[part] ?? 0) + took;
    emit({ type: "part", part, state: "end", milliseconds: took });
  };
  const timed: Timed = async (part, run) => {
    const started = performance.now();
    onPart(part);
    const result = await run();
    onPart(part, Math.round(performance.now() - started));
    return result;
  };

  return locked(options.databaseUrl, async (client) => {
    const facts = await readFacts(host, client);
    if (facts.target.move?.openedAt) {
      if (facts.provider === null) throw new StoreMoveError("The store has moved to PostgreSQL, but its API did not answer. Run the same command again.", "unknown");
      if (facts.provider !== "postgres") throw new StoreMoveError(`This PostgreSQL database opened on ${facts.target.move.openedAt} and may hold orders, but the API uses ${facts.provider}. A person must decide: point the API at this PostgreSQL database again, or give an empty one.`, "unknown");
      enter("open");
      await finishOpen(host, options);
      enter(null);
      return finishReceipt(host, options, facts.target.move.id, milliseconds);
    }
    const continues = facts.fence.id !== null && facts.fence.id === facts.target.move?.id;
    if (facts.provider === "postgres" && !(continues && facts.target.phase === "complete" && facts.closed === true)) {
      throw new StoreMoveError("The store's API already runs on PostgreSQL, and not on a copy this command made and still holds closed. Nothing was changed.", "unknown");
    }
    if (facts.closed === true && facts.fence.names.length === 0 && !facts.target.move) {
      throw new StoreMoveError("The store is closed, and not by a move: a deploy or a person closed it. Finish that first. Nothing was changed.", "closed");
    }

    let reads: Record<string, number> = {};
    if (!continues) {
      enter("check");
      const checked = await plan(host, options, client, facts);
      reads = checked.reads;
      if (checked.problems.length > 0) {
        if (facts.closed === true || facts.fence.names.length > 0) await goBack(host, options);
        throw new StoreMoveError(`The store cannot move yet. The shop is open on D1 as before.\n${checked.problems.map((problem) => `  ${problem}`).join("\n")}`, "open-on-d1");
      }
    }

    const id = continues ? facts.fence.id! : randomBytes(6).toString("hex");
    const files = stateFiles(options.stateDir, id);
    let opened = false;
    try {
      await mkdir(options.stateDir, { recursive: true, mode: 0o700 });
      // Slow, and the same whatever the store holds: done while it still sells.
      const schema = await compileCanonicalPostgresSchema();
      if (!continues) {
        await removeCopies(options.stateDir);
        await beginOnTarget(client, id, host.source);
      }

      enter("close");
      await client.query(`UPDATE ${MOVE_TABLE} SET closed_at = coalesce(closed_at, statement_timestamp())`);
      if (await host.closed() !== true) await timed("ask the API to close", () => host.setClosed(true));
      if (!continues) {
        // Requests that began before finish their writes in this minute; the triggers refuse whatever is left.
        await timed("let running requests end", () => untilSeen(async () => await host.closed() === true, "The closed store", settings(options)));
        await timed("close D1", () => applySql(host, options, "close", [
          ...facts.fence.names.map((name) => `DROP TRIGGER IF EXISTS ${quote(name)};`), ...closingTriggers(id, facts.tables),
        ]));
      }
      await assertClosed(host, id);

      enter("copy");
      if (!existsSync(files.copy)) {
        // Another file has other bytes: what PostgreSQL holds from the lost one starts again.
        if (continues) await beginOnTarget(client, id, host.source, facts.target.move!.closedAt);
        await takeCopy(host, facts.tables, files.copy, options.sqliteBinary ?? "sqlite3", timed);
      }
      const moved = readCopy(files.copy, readApplicationTableNames);
      const inD1 = await timed("count D1's rows", () => countRows(host, moved));
      const inCopy = readCopy(files.copy, (copy) => new Map(moved.map((table) => [table, Number(copy.prepare(`SELECT count(*) AS n FROM ${quote(table)}`).get()!.n)])));
      for (const table of moved) if (inD1.get(table) !== inCopy.get(table)) throw new Error(`D1 holds ${inD1.get(table)} rows of ${table} and its export ${inCopy.get(table)}.`);
      const rows = [...inCopy.values()].reduce((sum, count) => sum + count, 0);
      const { tables } = await migrateSqliteToPostgres({
        sourcePath: files.copy, checkpointPath: files.checkpoint, databaseUrl: options.databaseUrl, acknowledgedTargetHost: new URL(options.databaseUrl).hostname,
      }, {
        schema,
        onRows: (done) => {
          options.signal?.throwIfAborted();
          emit({ type: "progress", rows: done, of: rows });
        },
        onPart: (part, took) => {
          if (part === "read back" && took === undefined) enter("compare");
          onPart(part, took);
        },
      });
      const before = toNumbers(await host.query(NUMBERS_SQL));
      const answers: Row[][] = [];
      for (const sql of NUMBERS_SQL) answers.push((await client.query(sql)).rows);
      const after = toNumbers(answers);
      if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error("The orders, payments, stock or customers on PostgreSQL differ from D1's.");
      const { rows: unread } = await client.query("SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND reltuples < 0");
      if (unread.length > 0) throw new Error(`PostgreSQL has no statistics of ${unread.length} tables, so its first answers would be slow.`);
      // The copy is the store's last word only if D1 stayed closed to the end.
      await assertClosed(host, id);

      enter("switch");
      await host.setPostgres(options.databaseUrl);
      await untilSeen(async () => await host.provider() === "postgres" && await host.closed() === true && await host.ready(), "The API, ready on PostgreSQL,", served(options));

      options.signal?.throwIfAborted();
      const { rows: [size] } = await client.query(`SELECT pg_database_size(current_database()) AS bytes, closed_at FROM ${MOVE_TABLE}`);
      await writeReceipt(files.receipt, {
        version: STORE_MOVE_VERSION, id, source: host.source, target: targetName(options.databaseUrl), closedAt: size.closed_at.toISOString(), openedAt: null,
        tables: tables.map(({ name, rows: count, contentSha256 }) => ({ name, rows: count, sha256: contentSha256 })), rows,
        bytes: { d1: await host.bytes(), copy: statSync(files.copy).size, postgres: Number(size.bytes) },
        before, after, milliseconds, reads: { before: reads, after: {} }, warnings: [],
      });

      enter("open");
      const { rowCount } = await client.query(`UPDATE ${MOVE_TABLE} SET opened_at = statement_timestamp() WHERE id = $1 AND opened_at IS NULL`, [id]);
      if (rowCount !== 1) throw new Error("PostgreSQL lost the record of this move.");
      opened = true;
      await finishOpen(host, options);
      enter(null);
      return await finishReceipt(host, options, id, milliseconds);
    } catch (error) {
      if (opened) throw error instanceof StoreMoveError ? error : new StoreMoveError(`The store is open on PostgreSQL, but the end of the move failed: ${errorText(error)}`, "open-on-postgres");
      emit({ type: "back", reason: errorText(error) });
      await returnToD1(host, options, id, error);
      await removeCopies(options.stateDir);
      throw new StoreMoveError(`The move stopped and the shop is open on D1 as before. Nothing was lost.\n${errorText(error)}`, "open-on-d1");
    }
  });
}

const stateFiles = (stateDir: string, id: string) => ({
  copy: join(stateDir, `${id}.sqlite3`), checkpoint: join(stateDir, `${id}.checkpoint.json`), receipt: join(stateDir, `${id}.json`),
});

/** The copies hold the store's customers: none outlives its move. Receipts stay. */
async function removeCopies(stateDir: string): Promise<void> {
  for (const left of await readdir(stateDir)) if (/^[a-f0-9]{12}\.(sqlite3|checkpoint)/.test(left)) await rm(join(stateDir, left), { force: true });
}

const writeReceipt = (path: string, receipt: MoveReceipt) => writeFile(path, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });

/** After the opening: what is left to note and to throw away. */
async function finishReceipt(host: StoreHost, options: MoveOptions, id: string, milliseconds: Record<string, number>): Promise<MoveReceipt | null> {
  const { receipt: path } = stateFiles(options.stateDir, id);
  if (!existsSync(path)) return null;
  const receipt = JSON.parse(await readFile(path, "utf8")) as MoveReceipt;
  if (receipt.openedAt) return receipt;
  receipt.openedAt = new Date().toISOString();
  Object.assign(receipt.milliseconds, milliseconds);
  if (!await host.ready()) receipt.warnings.push("The API is open on PostgreSQL but does not call itself ready: run pnpm ops:check.");
  receipt.reads.after = await host.timeReads();
  await writeReceipt(path, receipt);
  await removeCopies(options.stateDir);
  return receipt;
}

async function returnToD1(host: StoreHost, options: MoveOptions, id: string, cause: unknown): Promise<void> {
  const stillClosed = (why: string) => new StoreMoveError(`The move stopped (${errorText(cause)}) and the shop is still closed: ${why}\nRun the same command to go on, or the same with --cancel to open the shop on D1.`, "closed");
  let move: MoveRow | null;
  try {
    // The answer to "opened" may be what was lost: only the row says whether D1 may serve again.
    move = await withTarget(options.databaseUrl, async (client) => (await readTarget(client)).move);
  } catch (error) {
    // Before the switch nothing could have opened, whatever PostgreSQL would say.
    if (await host.provider() !== "d1") throw stillClosed(errorText(error));
    move = null;
  }
  if (move?.id === id && move.openedAt) throw stillClosed("PostgreSQL has the store and D1 is out of use.");
  try {
    await goBack(host, options);
  } catch (error) {
    throw stillClosed(errorText(error));
  }
}

async function assertClosed(host: StoreHost, id: string): Promise<void> {
  const [names, triggers] = await host.query([TABLE_NAMES_SQL, TRIGGER_NAMES_SQL]) as [Row[], Row[]];
  if (readFence(triggers.map((row) => String(row.name)), storeTables(names.map((row) => String(row.name)))).id !== id) {
    throw new Error("D1 was opened while it was copied, so rows may be missing.");
  }
}

/** Opens the shop on D1 again, unless PostgreSQL already took over. */
export async function cancelMove(host: StoreHost, options: MoveOptions): Promise<void> {
  await locked(options.databaseUrl, async (client) => {
    const facts = await readFacts(host, client);
    if (facts.target.move?.openedAt) throw new StoreMoveError("The store has opened on PostgreSQL and may hold new orders there: there is no way back that keeps them.", facts.closed ? "closed" : "open-on-postgres");
    if (facts.fence.names.length === 0 && !facts.target.move) throw new StoreMoveError("No move to cancel: D1 is not closed by one and this PostgreSQL database holds none. Nothing was changed.", facts.closed ? "closed" : "open-on-d1");
    if (facts.provider === "postgres" && facts.closed !== true) throw new StoreMoveError("The store is open on PostgreSQL. Nothing was changed.", "open-on-postgres");
    try {
      await mkdir(options.stateDir, { recursive: true, mode: 0o700 });
      await goBack(host, options);
    } catch (error) {
      throw new StoreMoveError(`The shop did not open: ${errorText(error)}\nRun the same command again.`, "closed");
    }
    await removeCopies(options.stateDir);
  });
}

export async function readMove(host: StoreHost, databaseUrl: string): Promise<MoveFacts> {
  return withTarget(databaseUrl, (client) => readFacts(host, client));
}
