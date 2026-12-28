/**
 * Test-only harness: the real migrations applied to an in-memory node:sqlite
 * database, exposed through a D1-compatible binding (prepare/bind/all/first/
 * raw/run/batch with atomic batch semantics) or a stateful Turso connection.
 * Never import this from Worker code.
 */
import {
  DatabaseSync,
  type SQLInputValue,
  type SQLOutputValue,
} from "node:sqlite";
import { drizzle } from "drizzle-orm/d1";

import { withD1Errors } from "../d1-adapter";
import { refuseNulValues, sqliteDatabaseError } from "../errors";
import { observeD1Prepare } from "../read-observer";
import * as schema from "../schema";
import { createTursoDatabase } from "../turso-adapter";
import type { Database } from "../types";
import { compiledMigrationSql, migratedImage, restoreMigratedImage } from "./migrated-image";
import { applicationStatements, shadowFromEnvironment } from "./shadow";
import { recordCensusStatement } from "./statement-census";
import { batchAsWritten } from "../batch-helper";
import { checkBatchRules, checkSentAlone } from "./batch-rules";
import "./statement-writers";

export { createSqliteClock, type SqliteClock } from "./sqlite-clock";

export {
  CHAIN_REPLAY_TIMEOUT_MS,
  compiledMigrationSql,
  migratedImageCacheDirectory,
  migrationStepSql,
  prebuildMigratedImages,
  pruneMigratedImageCache,
  type MigratedImageTarget,
} from "./migrated-image";

type SqliteProvider = "d1" | "turso";
type Row = Record<string, SQLOutputValue>;

export interface MigratedSqliteOptions {
  provider?: SqliteProvider;
  /** Foreign-key enforcement. Defaults to ON, matching D1 (and node:sqlite's own default). */
  foreignKeys?: boolean;
  /** Apply only migrations whose file name sorts before this one (e.g. "0065_"). */
  beforeMigration?: string;
  /**
   * Replay every statement on the engine `SCALIUS_TEST_SHADOW` names (shadow.ts). Default: when set,
   * for a current schema with foreign keys on; `false` for a harness's own source copies.
   */
  shadow?: boolean;
}

/**
 * An in-memory SQLite database with the real schema applied. Migrations run
 * once per provider (and cut-off) for every test process (the image is shared
 * through a file); later databases restore that image.
 */
export function createMigratedSqlite(options: MigratedSqliteOptions = {}): DatabaseSync {
  const provider = options.provider ?? "d1";
  const sqlite = new DatabaseSync(":memory:");
  restoreMigratedImage(sqlite, migratedImage(provider, options.beforeMigration));
  // Table-rebuild migrations toggle the pragma themselves; set it last.
  sqlite.exec(`PRAGMA foreign_keys = ${options.foreignKeys === false ? "OFF" : "ON"}`);
  applyD1Limits(sqlite);
  const shadowable = options.shadow !== false && options.beforeMigration === undefined && options.foreignKeys !== false;
  return shadowable ? shadowFromEnvironment(sqlite) : sqlite;
}

/**
 * The SQLite limits Cloudflare D1 enforces (https://developers.cloudflare.com/d1/platform/limits/),
 * each confirmed against D1 and workerd. Local SQLite allows far more, so a
 * statement over one of them passes here and fails only on D1. `column` also
 * bounds an index, a GROUP BY/ORDER BY list and an UPDATE's SET terms. (The
 * documented 32 function arguments is not enforced: D1 runs a 40-argument call.)
 */
export const D1_SQLITE_LIMITS = {
  /** Columns per table and per result set ("too many columns in result set"). */
  column: 100,
  /** LIKE/GLOB pattern bytes, bound values included ("LIKE or GLOB pattern too complex"). */
  likePatternLength: 50,
  /** SQL statement text bytes ("statement too long"). */
  sqlLength: 100_000,
  /** Terms of a compound SELECT ("too many terms in compound SELECT"). */
  compoundSelect: 5,
  /** Expression tree depth ("Expression tree is too large (maximum depth 100)"), subqueries included. */
  exprDepth: 100,
} as const;

/**
 * Make a node:sqlite database refuse what D1 refuses. Set after the
 * migrations, which D1 applies through its own statement path.
 */
export function applyD1Limits(sqlite: DatabaseSync): void {
  Object.assign((sqlite as unknown as { limits: Record<string, number> }).limits, D1_SQLITE_LIMITS);
}

type BindValue = SQLInputValue | boolean;

/** D1 and Turso bind JS booleans as 1/0; node:sqlite rejects them. */
function sqliteValues(values: readonly BindValue[]): SQLInputValue[] {
  return values.map((value) => typeof value === "boolean" ? Number(value) : value);
}

export interface SqliteD1Result {
  results: Row[];
  success: true;
  /** `rows_written`: every row the statement wrote, its triggers' and FTS5's own included, as D1 reports it. */
  meta: { changes: number; last_row_id: number; rows_written: number };
}

export interface SqliteD1Statement {
  readonly query: string;
  readonly values: readonly SQLInputValue[];
  bind(...values: BindValue[]): SqliteD1Statement;
  all(): Promise<SqliteD1Result>;
  run(): Promise<SqliteD1Result>;
  raw(): Promise<SQLOutputValue[][]>;
  first(column?: string): Promise<unknown>;
  /** Synchronous execution used inside an atomic batch. */
  execute(): SqliteD1Result;
}

export interface SqliteD1Hooks {
  /** Runs for every executed statement (outside and inside batches). */
  onQuery?: (query: string, values: readonly SQLInputValue[]) => void;
  /**
   * Runs before a batch opens its transaction. Race tests use it to commit a
   * competing write between the caller's reads and its guarded batch.
   */
  beforeBatch?: (sqlite: DatabaseSync, statements: readonly SqliteD1Statement[]) => void | Promise<void>;
}

/** Cloudflare D1 rejects a statement with more than 100 bound parameters. */
export const D1_MAX_BOUND_PARAMETERS = 100;

function assertD1ParameterLimit(values: readonly SQLInputValue[]): void {
  if (values.length > D1_MAX_BOUND_PARAMETERS) {
    throw new Error(`D1_ERROR: too many SQL variables (${values.length} bound; D1 allows ${D1_MAX_BOUND_PARAMETERS})`);
  }
}

const totalChangesStatements = new WeakMap<DatabaseSync, ReturnType<DatabaseSync["prepare"]>>();

/** Every row the connection has written (statements, triggers and virtual tables). */
function totalChanges(sqlite: DatabaseSync): number {
  let statement = totalChangesStatements.get(sqlite);
  if (!statement) {
    statement = sqlite.prepare("SELECT total_changes() AS n");
    totalChangesStatements.set(sqlite, statement);
  }
  return Number((statement.get() as { n: number }).n);
}

/** A copy of the connection's main database, for `openSqliteImage` (node:sqlite serialize, Node 24). */
export function sqliteImage(sqlite: DatabaseSync): Uint8Array {
  return (sqlite as DatabaseSync & { serialize(): Uint8Array }).serialize();
}

/** A new connection on an image from `sqliteImage`, with D1's foreign keys and limits. */
export function openSqliteImage(image: Uint8Array): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  restoreMigratedImage(sqlite, image);
  sqlite.exec("PRAGMA foreign_keys = ON");
  applyD1Limits(sqlite);
  return sqlite;
}

/**
 * A connection handle whose database a harness can replace (a checkpoint's rewind): the D1
 * binding, Drizzle and the test keep the handle, `replace` swaps the connection behind it and
 * closes the old one. node:sqlite crashes (SIGBUS) when a connection that has prepared
 * statements deserializes an image, so a rewind opens a new connection (`openSqliteImage`):
 * register the connection's functions (a test clock) on it again.
 */
export function replaceableSqlite(first: DatabaseSync): { sqlite: DatabaseSync; replace(next: DatabaseSync): void } {
  let current = first;
  const sqlite = new Proxy(Object.create(DatabaseSync.prototype) as DatabaseSync, {
    get: (_target, key) => {
      const value = Reflect.get(current, key, current) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(current) : value;
    },
    set: (_target, key, value) => Reflect.set(current, key, value, current),
  });
  return {
    sqlite,
    replace(next) {
      const previous = current;
      current = next;
      totalChangesStatements.delete(sqlite);
      previous.close();
    },
  };
}

function execute(
  sqlite: DatabaseSync,
  query: string,
  values: readonly SQLInputValue[],
  hooks: SqliteD1Hooks,
): SqliteD1Result {
  assertD1ParameterLimit(values);
  hooks.onQuery?.(query, values);
  recordCensusStatement(query);
  const statement = sqlite.prepare(query);
  const written = totalChanges(sqlite);
  if (statement.columns().length === 0) {
    const result = statement.run(...values);
    return {
      results: [],
      success: true,
      meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid), rows_written: totalChanges(sqlite) - written },
    };
  }
  const results = statement.all(...values) as Row[];
  return { results, success: true, meta: { changes: 0, last_row_id: 0, rows_written: totalChanges(sqlite) - written } };
}

/** This binding fails as the D1 adapter does: with a `DatabaseError` mapped from node:sqlite's own error. */
async function d1Errors<T>(work: () => T): Promise<T> {
  try {
    return applicationStatements(work);
  } catch (error) {
    throw sqliteDatabaseError(error, "d1");
  }
}

function statement(
  sqlite: DatabaseSync,
  query: string,
  values: readonly SQLInputValue[],
  hooks: SqliteD1Hooks,
): SqliteD1Statement {
  return {
    query,
    values,
    bind: (...next) => {
      refuseNulValues(next, "d1");
      return statement(sqlite, query, sqliteValues(next), hooks);
    },
    all: () => d1Errors(() => (checkSentAlone(query), execute(sqlite, query, values, hooks))),
    run: () => d1Errors(() => (checkSentAlone(query), execute(sqlite, query, values, hooks))),
    raw: () => d1Errors(() => {
      checkSentAlone(query);
      assertD1ParameterLimit(values);
      hooks.onQuery?.(query, values);
      recordCensusStatement(query);
      const prepared = sqlite.prepare(query);
      prepared.setReturnArrays(true);
      return prepared.all(...values) as unknown as SQLOutputValue[][];
    }),
    first: (column) => d1Errors(() => {
      checkSentAlone(query);
      const row = execute(sqlite, query, values, hooks).results[0];
      return column ? row?.[column] ?? null : row ?? null;
    }),
    execute: () => execute(sqlite, query, values, hooks),
  };
}

/**
 * Run `work` inside BEGIN IMMEDIATE; roll back on any error. Inside a test's
 * own open transaction (reading uncommitted state) it is a savepoint, still
 * all-or-nothing.
 */
export function sqliteTransaction<T>(sqlite: DatabaseSync, work: () => T): T {
  if (sqlite.isTransaction) {
    sqlite.exec("SAVEPOINT sqlite_d1_batch");
    try {
      const result = work();
      sqlite.exec("RELEASE sqlite_d1_batch");
      return result;
    } catch (error) {
      // A batch that ended the caller's transaction left no savepoint to undo: the error is the batch's own.
      if (sqlite.isTransaction) {
        sqlite.exec("ROLLBACK TO sqlite_d1_batch");
        sqlite.exec("RELEASE sqlite_d1_batch");
      }
      throw error;
    }
  }
  sqlite.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    sqlite.exec("COMMIT");
    return result;
  } catch (error) {
    if (sqlite.isTransaction) sqlite.exec("ROLLBACK");
    throw error;
  }
}

/** The text of a statement as its caller built it: a raw one (`db.run(sql)`) says it in another way. */
function statementText(entry: unknown): string {
  const statement = entry as { toSQL?(): { sql: string }; getQuery?(): { sql: string } };
  return (statement.toSQL?.() ?? statement.getQuery!()).sql;
}

/**
 * A D1Database binding over node:sqlite. `batch` is all-or-nothing like D1.
 * The binding applies D1's limits to its connection itself, so no caller
 * (a harness's restored copy, an audit over a file) can open one that
 * accepts what D1 refuses.
 */
export function createSqliteD1Binding(sqlite: DatabaseSync, hooks: SqliteD1Hooks = {}): D1Database {
  applyD1Limits(sqlite);
  const binding = {
    prepare: (query: string) => statement(sqlite, query, [], hooks),
    async batch(statements: SqliteD1Statement[]) {
      const sent = statements.map(({ query }) => query);
      checkBatchRules(batchAsWritten.getStore()?.map(statementText) ?? sent, sent);
      await hooks.beforeBatch?.(sqlite, statements);
      return d1Errors(() => sqliteTransaction(sqlite, () => statements.map((entry) => entry.execute())));
    },
    async exec(query: string) {
      sqlite.exec(query);
      return { count: 1, duration: 0 };
    },
  };
  return binding as unknown as D1Database;
}

type Statement = ReturnType<D1Database["prepare"]>;

/**
 * Models Hyperdrive's default query cache (tests of the read-freshness probe): a read is answered from the first
 * result for the same SQL text and parameters; writes go to the database.
 */
export function withSimulatedQueryCache(binding: D1Database): D1Database {
  const cache = new Map<string, unknown>();
  const cached = (statement: Statement, query: string, values: unknown[]): Statement => {
    if (!/^\s*select\b/i.test(query)) return statement;
    const key = `${query}\u0000${JSON.stringify(values)}`;
    const remember = <T>(method: "all" | "raw" | "first", run: () => Promise<T>) => async () => {
      const entry = `${method}\u0000${key}`;
      if (!cache.has(entry)) cache.set(entry, await run());
      return cache.get(entry) as T;
    };
    return {
      ...statement,
      bind: (...next: unknown[]) => cached(statement.bind(...next), query, next),
      all: remember("all", () => statement.all()),
      raw: remember("raw", () => statement.raw()),
      first: remember("first", () => statement.first()),
    } as Statement;
  };
  return {
    ...binding,
    prepare: (query: string) => cached(binding.prepare(query), query, []),
    batch: binding.batch.bind(binding),
  } as D1Database;
}

export interface SqliteTursoHooks {
  onBatch?: (mode: string | undefined, statementCount: number) => void;
  writeBatchMode?: "immediate" | "concurrent";
}

/**
 * A Turso Database over node:sqlite using the real Turso adapter. The fake
 * connection preserves raw rows, read/write transaction modes, and rollback;
 * it deliberately does not emulate MVCC scheduling.
 */
export function createSqliteTursoDatabase(sqlite: DatabaseSync, hooks: SqliteTursoHooks = {}): Database {
  return createTursoDatabase(
    { url: "turso://sqlite-test.turso.io", authToken: "test" },
    {
      connect: () => ({
        async batch(statements, options) {
          hooks.onBatch?.(options?.mode, statements.length);
          const run = () => statements.map((entry) => {
            const sql = typeof entry === "string" ? entry : entry.sql;
            const args = typeof entry === "string" || entry.args === undefined ? [] : entry.args;
            if (!Array.isArray(args)) throw new Error("The SQLite Turso harness accepts positional arguments only.");
            const values = sqliteValues(args as BindValue[]);
            recordCensusStatement(sql);
            const prepared = sqlite.prepare(sql);
            if (prepared.columns().length === 0) {
              const result = prepared.run(...values);
              return { rows: [], rowsAffected: Number(result.changes) };
            }
            prepared.setReturnArrays(true);
            return { columns: prepared.columns().map((column) => column.name), rows: prepared.all(...values) as unknown[], rowsAffected: 0 };
          });
          if (options?.mode === undefined) return applicationStatements(run);
          sqlite.exec(options.mode === "read" ? "BEGIN" : "BEGIN IMMEDIATE");
          try {
            const results = applicationStatements(run);
            sqlite.exec("COMMIT");
            return results;
          } catch (error) {
            if (sqlite.isTransaction) sqlite.exec("ROLLBACK");
            throw error;
          }
        },
      }),
      writeBatchMode: hooks.writeBatchMode ?? "concurrent",
    },
  );
}

export interface SqliteTestDatabase {
  sqlite: DatabaseSync;
  binding: D1Database;
  db: Database;
}

/** Migrated in-memory SQLite + D1 binding + Drizzle client with the full schema. */
export function createSqliteD1Database(
  options: MigratedSqliteOptions & SqliteD1Hooks & { sqlite?: DatabaseSync } = {},
): SqliteTestDatabase {
  const sqlite = options.sqlite ?? createMigratedSqlite(options);
  const binding = createSqliteD1Binding(sqlite, options);
  // Observed and counted like the production D1 request client, so read capture and a request's writes work in tests.
  return { sqlite, binding, db: drizzle(observeD1Prepare(withD1Errors(binding)), { schema }) as unknown as Database };
}
