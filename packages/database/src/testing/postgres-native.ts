/**
 * Test-only harness for the opt-in native PostgreSQL suites
 * (`*.postgres-native.test.ts`). Point `SCALIUS_TEST_POSTGRES_URL` at a
 * disposable server; every call to `createNativePostgres()` creates its own
 * database there; its `close()` releases it immediately and
 * `closeNativePostgres()` (an `afterAll`) drops any still open, so a
 * suite never assumes a schema or rows that another suite left behind.
 *
 * A database is the canonical PostgreSQL schema (DDL only) plus the rows the
 * migrations seed. The seed is read from a pristine, fully migrated SQLite
 * database and loaded between the table DDL and the indexes and triggers, so a
 * new migration that seeds a row reaches every suite without an edit here, and
 * the load needs no superuser (no trigger or constraint switch-off).
 *
 * Building that takes seconds, so it is built once per server: a template
 * database named by the digest of the schema, the seed rows and the locale
 * (`scalius_tpl_<digest>`), which every test database then copies
 * (`CREATE DATABASE … TEMPLATE`). A change to any of them names a new
 * template; one advisory lock per name makes concurrent test processes build
 * it once. A template stays on the server for later runs until a day passes
 * with no test process opening it and another template is built. Databases that
 * killed test processes left there go as later ones start.
 *
 * Never import this from Worker code.
 */
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { Client, Pool, type PoolClient, types } from "pg";

import { connectNativePostgres, createPostgresDatabase, type NativePostgresConnectionOptions, type PostgresConnection } from "../postgres-adapter";
import { createStatementNames } from "../postgres-statement-names";
import type { Database } from "../types";
import "./statement-writers";
import { specialSql } from "./plain-sql";
import { createMigratedSqlite } from "./sqlite-d1";

/**
 * Each test copies its own database from a template and a suite may load a
 * large fixture, which takes longer than vitest's default 5 s. A suite gives
 * its `describe` this timeout (`{ timeout: NATIVE_POSTGRES_TEST_TIMEOUT }`)
 * so the set passes without a `--testTimeout` flag.
 */
export const NATIVE_POSTGRES_TEST_TIMEOUT = 180_000;

/** The disposable server's URL, or undefined (the suites then skip). */
export function nativePostgresUrl(): string | undefined {
  return process.env.SCALIUS_TEST_POSTGRES_URL?.trim() || undefined;
}

export interface NativePostgres {
  /** The application's database, through the production adapter. */
  db: Database;
  /** What `db` runs on, for a Worker's `env.POSTGRES_CONNECTION`: every suite reaches its database through this. */
  connection: PostgresConnection;
  /** A raw session on the same database; `bigint` columns read as numbers. */
  client: Client;
  /** This database's own connection URL. */
  url: string;
  name: string;
  /** Release this store now, including its admin session; safe to call repeatedly. */
  close(): Promise<void>;
}

export interface NativePostgresOptions {
  /** A short word in the database name, to tell leftovers apart. */
  label: string;
  /** Load the rows the migrations seed (default). `false`: the bare schema. */
  seed?: boolean;
  /**
   * The database's default collation. A hosted server speaks a language ("en-US", the default here): it orders
   * text and changes case by it, É included, so SQL that leans on SQLite's byte order fails its test. "C": bytes.
   */
  collation?: "en-US" | "C";
  /** Wraps the connection the application's database uses (fault injection). */
  connection?: (connection: PostgresConnection) => PostgresConnection;
  /** Released only by its own `close()`, never by `closeNativePostgres` (a shadow store outlives a suite's stores). */
  detached?: boolean;
}

/**
 * The migration runner's own bookkeeping. The canonical schema is created, not
 * migrated, so a copy of its ledger would describe a history this database
 * never had.
 */
const NOT_SEEDED = new Set(["scalius_schema_migrations"]);

/** PostgreSQL binds at most 65,535 parameters per statement. */
const MAX_PARAMETERS = 60_000;

/**
 * Sessions the adapter may hold at once on one test database. The adapter
 * opens a session per operation (Hyperdrive pools them in production); here a
 * pool reuses them, and a burst still gets one session per operation.
 */
const POOL_SESSIONS = 40;

const parseBigint = ((oid: number, format?: "text" | "binary") =>
  oid === 20 ? Number : types.getTypeParser(oid, format)) as typeof types.getTypeParser;

/**
 * The schema compiler is a script, outside the package's type graph (its
 * own types target tsx, not the Worker): it is loaded by a computed specifier,
 * so a Worker typecheck never follows it.
 */
const SCHEMA_SCRIPT = "../../scripts/postgres-schema";
interface CanonicalSchema {
  /** The tables: load the seed after this and before `postDataSql`. */
  preDataSql: string;
  /** The indexes and triggers. */
  postDataSql: string;
}
type SeedTables = Array<{ name: string; rows: Array<Record<string, SQLOutputValue>> }>;
let canonicalSchema: Promise<CanonicalSchema> | null = null;
let migrationSeed: { tables: SeedTables; digest: string } | null = null;
const templates = new Map<string, Promise<string>>();
const open = new Set<() => Promise<void>>();

function quote(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

/** Tables with rows in the migrated SQLite database, parents before the tables that reference them. */
function seededTables(sqlite: DatabaseSync): SeedTables {
  const names = (sqlite.prepare(`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' AND name NOT LIKE 'd1_%' AND name NOT LIKE '_cf_%'
    ORDER BY name
  `).all() as Array<{ name: string }>).map((row) => row.name).filter((name) => !NOT_SEEDED.has(name));
  const withRows = new Map<string, Array<Record<string, SQLOutputValue>>>();
  for (const name of names) {
    const rows = sqlite.prepare(`SELECT * FROM ${quote(name)}`).all() as Array<Record<string, SQLOutputValue>>;
    if (rows.length > 0) withRows.set(name, rows);
  }
  const ordered: string[] = [];
  const seen = new Set<string>();
  const visit = (name: string) => {
    if (seen.has(name)) return;
    seen.add(name);
    const parents = sqlite.prepare(`PRAGMA foreign_key_list(${quote(name)})`).all() as Array<{ table: string }>;
    for (const { table } of parents) if (withRows.has(table)) visit(table);
    ordered.push(name);
  };
  for (const name of withRows.keys()) visit(name);
  return ordered.map((name) => ({ name, rows: withRows.get(name)! }));
}

/**
 * Inserts the tables' rows, many rows per statement, into the tables the
 * PostgreSQL database has, then analyzes them: a store fresh from a bulk load
 * has no statistics until autovacuum finds it, and the planner's guesses
 * without them made fixture reads several times slower.
 */
async function insertTables(client: Client, tables: SeedTables): Promise<void> {
  const present = new Set((await client.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()",
  )).rows.map((row) => row.table_name as string));
  const loaded = tables.filter(({ name }) => present.has(name));
  for (const { name, rows } of loaded) {
    const columns = Object.keys(rows[0]!);
    const perStatement = Math.max(1, Math.floor(MAX_PARAMETERS / columns.length));
    for (let start = 0; start < rows.length; start += perStatement) {
      const chunk = rows.slice(start, start + perStatement);
      const tuples = chunk.map((_, row) =>
        `(${columns.map((_, column) => `$${row * columns.length + column + 1}`).join(", ")})`);
      await client.query(
        `INSERT INTO ${quote(name)} (${columns.map(quote).join(", ")}) VALUES ${tuples.join(", ")}`,
        chunk.flatMap((row) => columns.map((column) => {
          const value = row[column];
          return typeof value === "bigint" ? value.toString() : value;
        })),
      );
    }
  }
  if (loaded.length > 0) await client.query(`ANALYZE ${loaded.map(({ name }) => quote(name)).join(", ")}`);
}

/**
 * Copies the rows of a migrated SQLite database (by default the pristine
 * current one: the migration seed) into the tables the PostgreSQL database
 * has. Load it between a schema bundle's `preDataSql` and `postDataSql`.
 */
export async function loadMigrationSeed(
  client: Client,
  sqlite?: DatabaseSync,
): Promise<void> {
  const seed = sqlite ?? createMigratedSqlite({ provider: "turso", shadow: false });
  try {
    await insertTables(client, seededTables(seed));
  } finally {
    if (!sqlite) seed.close();
  }
}

function currentMigrationSeed(): { tables: SeedTables; digest: string } {
  if (migrationSeed) return migrationSeed;
  const sqlite = createMigratedSqlite({ provider: "turso", shadow: false });
  try {
    const tables = seededTables(sqlite);
    const digest = createHash("sha256").update(JSON.stringify(tables, (_, value: unknown) =>
      typeof value === "bigint" ? `${value}n` : value)).digest("hex");
    return migrationSeed = { tables, digest };
  } finally {
    sqlite.close();
  }
}

/**
 * Every test database names its collation: "C" unless the test asks for an ICU locale. The
 * server's own default (en_US.utf8 in the postgres image, "C" on `ci:local`'s cluster) never
 * decides how a test sorts text.
 */
function localeSql(collation: "en-US" | "C"): string {
  return collation === "en-US"
    ? " TEMPLATE template0 ENCODING 'UTF8' LOCALE 'C' LOCALE_PROVIDER icu ICU_LOCALE 'en-US'"
    : " TEMPLATE template0 ENCODING 'UTF8' LOCALE 'C' LOCALE_PROVIDER libc";
}

/** Raise it when the way a template is built changes, so no server keeps one built the old way. */
const TEMPLATE_BUILD = 2;

/** A template no test process has opened for this long is dropped when another one is built. */
const TEMPLATE_IDLE_MS = 24 * 60 * 60 * 1000;

/** Every test database's name starts so; its store's admin session carries the whole name (`application_name`) until it is closed. */
const TEST_DATABASE = "scalius_test_";

/**
 * Drops test databases whose owner is gone: a killed process never reaches its own drop, and the
 * server ends its session. A few per call, so a long list never holds one test back.
 */
export async function dropOrphanDatabases(admin: Client, limit = 20): Promise<void> {
  const orphans = await admin.query(
    `SELECT datname FROM pg_database WHERE starts_with(datname, $1)
      AND NOT EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name = pg_database.datname) LIMIT $2`,
    [TEST_DATABASE, limit],
  );
  for (const { datname } of orphans.rows) await admin.query(`DROP DATABASE IF EXISTS ${quote(datname)} WITH (FORCE)`).catch(() => undefined);
}

/** A template's comment is when a test process last opened it. */
async function markTemplateUsed(admin: Client, template: string): Promise<void> {
  await admin.query(`COMMENT ON DATABASE ${template} IS '${Date.now()}'`);
}

/**
 * The template for this schema, seed and locale on the server `admin` is
 * connected to, built under its advisory lock unless another process (or an
 * earlier run) already did.
 */
async function ensureTemplate(admin: Client, serverUrl: string, schema: CanonicalSchema, seed: boolean, collation: "en-US" | "C"): Promise<string> {
  const seedRows = seed ? currentMigrationSeed() : null;
  const digest = createHash("sha256")
    .update(JSON.stringify([TEMPLATE_BUILD, schema.preDataSql, schema.postDataSql, seedRows?.digest ?? null, collation]))
    .digest("hex").slice(0, 24);
  const template = `scalius_tpl_${digest}`;
  const building = `${template}_build`;
  await admin.query("SELECT pg_advisory_lock(hashtext($1))", [template]);
  try {
    const exists = Boolean((await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [template])).rowCount);
    if (exists) {
      await markTemplateUsed(admin, template);
      return template;
    }
    // Templates of other schemas that no test process has opened for a day.
    const stale = (await admin.query(
      `SELECT datname FROM pg_database WHERE datname ~ '^scalius_tpl_[0-9a-f]{24}$' AND datname <> $1
        AND CASE WHEN shobj_description(oid, 'pg_database') ~ '^[0-9]+$' THEN shobj_description(oid, 'pg_database')::bigint END < $2`,
      [template, Date.now() - TEMPLATE_IDLE_MS],
    )).rows.map((row) => row.datname as string);
    for (const name of stale) await admin.query(`DROP DATABASE IF EXISTS ${name}`).catch(() => undefined);
    // A build that a killed process left half done.
    await admin.query(`DROP DATABASE IF EXISTS ${building} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${building}${localeSql(collation)}`);
    const url = new URL(serverUrl);
    url.pathname = `/${building}`;
    const client = new Client({ connectionString: url.toString() });
    try {
      await client.connect();
      await client.query(schema.preDataSql);
      if (seedRows) await insertTables(client, seedRows.tables);
      await client.query(schema.postDataSql);
    } finally {
      await client.end();
    }
    // Renamed only once complete, and never opened again: a copy needs its template idle.
    await admin.query(`ALTER DATABASE ${building} RENAME TO ${template}`);
    await admin.query(`ALTER DATABASE ${template} WITH ALLOW_CONNECTIONS false`);
    await markTemplateUsed(admin, template);
    return template;
  } finally {
    await admin.query("SELECT pg_advisory_unlock(hashtext($1))", [template]);
  }
}

type PooledSession = ReturnType<NonNullable<NativePostgresConnectionOptions["createClient"]>>;

/**
 * The production transport over a pool of this database's sessions. The
 * adapter keeps no session state but the plans it names (every operation is one
 * BEGIN … COMMIT, its settings transaction-local), so reusing a session is
 * invisible to it, as a pooler's is in production; a session whose operation
 * failed is discarded, never reused. `connectNativePostgres` with its own
 * sessions stays proved by the suites that pass it directly (postgres-chain,
 * the race suites).
 */
function pooledConnection(url: string): { connection: PostgresConnection; close(): Promise<void> } {
  const pool = new Pool({ connectionString: url, max: POOL_SESSIONS, pipeline: true });
  // A dropped database ends its idle sessions; that is not a test failure.
  pool.on("error", () => undefined);
  const createClient = (): PooledSession => {
    let session: PoolClient | undefined;
    let failed = false;
    return {
      async connect() { session = await pool.connect(); },
      async query(config) {
        try {
          return await session!.query(config) as unknown as Awaited<ReturnType<PooledSession["query"]>>;
        } catch (error) {
          failed = true;
          throw error;
        }
      },
      async end() {
        session?.release(failed);
        session = undefined;
      },
    };
  };
  return { connection: connectNativePostgres(url, { createClient }), close: () => pool.end() };
}

/** The application names no sequence, lock or session itself (plain-sql.ts): a statement that does fails its test. */
function plainSqlOnly(connection: PostgresConnection): PostgresConnection {
  return {
    async run(statements, how) {
      for (const { text } of statements) {
        const special = specialSql(text);
        if (special) throw new Error(`The store asks PostgreSQL for ${special} itself. Use a constraint, a guarded write or holdRows: ${text.slice(0, 200)}`);
      }
      return connection.run(statements, how);
    },
  };
}

/**
 * `SCALIUS_TEST_POSTGRES_MODULE` names a file that exports this: it gets every store as the suites would, and may
 * change it first or put its own way there in between. So the same suites run on a store an upgrade made, through a
 * pooler, or through the connection a host will hand the Worker (`env.POSTGRES_CONNECTION`).
 */
export type PrepareTestStore = (store: { url: string; name: string }) => Promise<{
  /** What the application runs on; without one, the suites' own pool on `url`. */
  connection?: PostgresConnection;
  /** Where the suites' raw `client` looks and writes, and the pool without a `connection`; `store.url` without one. */
  url?: string;
  close?(): Promise<void>;
}>;

async function preparedStore(store: { url: string; name: string }): Promise<Awaited<ReturnType<PrepareTestStore>>> {
  const file = process.env.SCALIUS_TEST_POSTGRES_MODULE?.trim();
  if (!file) return {};
  const { prepareTestStore } = await import(/* @vite-ignore */ file) as { prepareTestStore: PrepareTestStore };
  return prepareTestStore(store);
}

/** A fresh database on the disposable server: the canonical schema and the migration seed. */
export async function createNativePostgres(options: NativePostgresOptions): Promise<NativePostgres> {
  const serverUrl = nativePostgresUrl();
  if (!serverUrl) throw new Error("SCALIUS_TEST_POSTGRES_URL is not set.");
  canonicalSchema ??= (import(/* @vite-ignore */ SCHEMA_SCRIPT) as Promise<{
    compileCanonicalPostgresSchema(): Promise<CanonicalSchema>;
  }>).then((script) => script.compileCanonicalPostgresSchema());
  const schema = await canonicalSchema;

  // Within PostgreSQL's 63 bytes: a longer name is cut without a word, and with it what makes it unique.
  const label = options.label.replace(/[^a-z0-9]/gi, "_").slice(0, 17);
  const name = `${TEST_DATABASE}${label}_${randomUUID().replaceAll("-", "")}`;
  const admin = new Client({ connectionString: serverUrl, application_name: name });
  const url = new URL(serverUrl);
  url.pathname = `/${name}`;
  let client: Client | undefined;
  let prepared: Awaited<ReturnType<PrepareTestStore>> = {};
  let pooled: ReturnType<typeof pooledConnection> | undefined;
  let created = false;
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => closing ??= (async () => {
    try {
      await client?.end().catch(() => undefined);
      await prepared.close?.().catch(() => undefined);
      if (created) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    } finally {
      try {
        await pooled?.close().catch(() => undefined);
        await admin.end();
      } finally {
        open.delete(close);
      }
    }
  })();
  // Register before opening either session so partial setup also releases it.
  if (!options.detached) open.add(close);
  try {
    await admin.connect();
    const key = JSON.stringify([options.seed !== false, options.collation ?? "en-US"]);
    let template = templates.get(key);
    if (!template) {
      await dropOrphanDatabases(admin);
      template = ensureTemplate(admin, serverUrl, schema, options.seed !== false, options.collation ?? "en-US");
      templates.set(key, template);
      template.catch(() => templates.delete(key));
    }
    // Copied as files, not through the write-ahead log, which makes concurrent copies wait for each other.
    await admin.query(`CREATE DATABASE ${name} TEMPLATE ${await template} STRATEGY FILE_COPY`);
    created = true;
    // A copy does not take its template's settings: as every store has it (postgres-jit.ts).
    await admin.query(`ALTER DATABASE ${name} SET jit = off`);
    prepared = await preparedStore({ url: url.toString(), name });
    const reached = prepared.url ?? url.toString();
    client = new Client({ connectionString: reached, types: { getTypeParser: parseBigint } });
    await client.connect();
    const own = plainSqlOnly(prepared.connection ?? (pooled = pooledConnection(reached)).connection);
    const connection = options.connection?.(own) ?? own;
    // Every text sent twice gets a name, so the suites run on kept plans.
    return { db: createPostgresDatabase(connection, { names: createStatementNames({ after: 1 }) }), connection, client, url: reached, name, close };
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}

/**
 * Makes every later write to this database fail, for a store that a suite's
 * cases share (its `beforeAll` loads it once): a case that wrote would make
 * the next one depend on the order they run in.
 */
export async function freezeNativePostgres(client: Client): Promise<void> {
  await client.query(`
    CREATE FUNCTION scalius_test_frozen() RETURNS trigger LANGUAGE plpgsql AS $frozen$
    BEGIN RAISE EXCEPTION 'this shared test store is read-only: % on %', TG_OP, TG_TABLE_NAME; END $frozen$;
    DO $freeze$ DECLARE target record; BEGIN
      FOR target IN SELECT schemaname, tablename FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema') LOOP
        EXECUTE format('CREATE TRIGGER scalius_test_frozen BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON %I.%I FOR EACH STATEMENT EXECUTE FUNCTION scalius_test_frozen()', target.schemaname, target.tablename);
      END LOOP;
    END $freeze$;
  `);
}

/** Drops every database this process created. Call it from `afterAll`. */
export async function closeNativePostgres(): Promise<void> {
  const errors: unknown[] = [];
  for (const close of [...open].reverse()) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  if (errors.length > 0) throw new AggregateError(errors, "Failed to close PostgreSQL test stores.");
}
