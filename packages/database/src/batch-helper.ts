// packages/database/src/batch-helper.ts
// Type-safe wrapper around D1's db.batch().

import { AsyncLocalStorage } from "node:async_hooks";
import type { Database } from "./types";
import type { BatchItem, BatchResponse } from "drizzle-orm/batch";
import { eq, getTableColumns, sql, type SQL } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { registeredDatabaseProvider, registeredSnapshotWrites } from "./provider";
import { WRITE_STATEMENT } from "./read-observer";
import { cacheClock, checkoutFences } from "./schema/system";
import { HOLD_IN_THIS_ORDER } from "./waiting-writes";

type SQLiteBatchItem = BatchItem<"sqlite">;
type DynamicBatchDatabase = Database & {
  batch<T extends readonly SQLiteBatchItem[]>(
    statements: T,
  ): Promise<BatchResponse<T>>;
};

const BATCH_GUARD_MARKER = /^[A-Z_][A-Z0-9_]*$/;

const heldCacheClock = new AsyncLocalStorage<{ coarse: boolean }>();

function writes(statement: SQLiteBatchItem): boolean {
  try {
    const query = (statement as unknown as { toSQL?: () => { sql: string } }).toSQL?.();
    // A statement whose text cannot be read is treated as a write (holding the clock for a read is never wrong).
    return query ? WRITE_STATEMENT.test(query.sql) : true;
  } catch {
    return true;
  }
}

/**
 * Runs `work` with the cache clock held in every write batch it sends through
 * `safeBatch`: for a batch that changes many rows naming the same dependency
 * keys (90 products of one category, a product and its SKUs). Without it each
 * trigger moves the clock, so the next row's trigger writes the shared keys
 * again; held (0267_held_cache_clock), every key of the batch takes the one value
 * the clock reaches at its end, and a key that has it is not written again.
 * The flag is set and cleared inside the batch's own transaction, so no other
 * write sees it and a failed batch leaves none. PostgreSQL gives a
 * transaction one clock value by itself.
 *
 * With `coarse` (migration 0100, a catalogue-wide rebuild) the batch's
 * changes advance only `store`, never each row's keys.
 */
export function holdCacheClock<T>(work: () => Promise<T>, options: { coarse?: boolean } = {}): Promise<T> {
  return heldCacheClock.run({ coarse: options.coarse === true }, work);
}

/** The statements that only hold a row (`holdRows`). */
const holds = new WeakSet<object>();
/** A batch as its caller wrote it, holds included, while it is sent: the test databases read it (testing/batch-rules.ts). */
export const batchAsWritten = new AsyncLocalStorage<readonly SQLiteBatchItem[]>();

function hold(statement: SQLiteBatchItem): SQLiteBatchItem {
  holds.add(statement);
  return statement;
}

/** The columns a hold may write unchanged, first found: none is in a key, so a row that names the held one is not kept waiting. */
const HELD_COLUMNS = ["updatedAt", "version", "revision", "refreshedAt", "value", "beforeUnits", "voidedAt"] as const;
type HeldColumn = (typeof HELD_COLUMNS)[number];
/** A table with at least one of them. */
type HoldableTable = SQLiteTable & { [Name in HeldColumn]: Record<Name, SQLiteColumn> }[HeldColumn];

/**
 * Holds rows this batch decides on and does not change, until it commits: put
 * it before the guard that asks. PostgreSQL and Turso's concurrent writes show
 * a batch what was committed, never what another batch is about to commit: two
 * that each read what the other writes would both pass. A hold is a write that
 * changes nothing, so the two meet on the row, and the later one waits for it
 * or runs again. Rows are held one by one in the order of their ids: two batches
 * that hold the same rows never wait for each other in a circle.
 *
 * A database that runs its writes one at a time needs none: `safeBatch` leaves
 * them out there, and their place in the results holds nothing.
 */
export function holdRows(db: Database, table: HoldableTable & { id: SQLiteColumn }, ids: string | readonly string[]): SQLiteBatchItem[] {
  return [...new Set(typeof ids === "string" ? [ids] : ids)].sort().map((id) => holdRow(db, table, eq(table.id, id)));
}

/** `holdRows` for the one row a condition names. */
export function holdRow(db: Database, table: HoldableTable, key: SQL): SQLiteBatchItem {
  const columns = getTableColumns(table);
  const name = HELD_COLUMNS.find((column) => column in columns)!;
  return hold(db.update(table).set({ [name]: sql`${columns[name]!}` } as never).where(key) as unknown as SQLiteBatchItem);
}

/**
 * `holdRows` for every row a condition names, however many: in the order of `key`, too. A plain write of them holds each
 * as its plan comes to it, and two such writes with another plan each would wait for one another.
 */
export function holdRowsWhere(db: Database, table: HoldableTable, key: SQLiteColumn, condition: SQL): SQLiteBatchItem {
  return holdRow(db, table, sql`${key} IN (SELECT ${key} FROM ${table} WHERE ${condition} ORDER BY ${key} ${sql.raw(HOLD_IN_THIS_ORDER)})`);
}

/**
 * Holds one named row, for a rule over rows that no single one of them can
 * stand for (which categories are under which, which files the texts of the store show,
 * how many of a kind there may be).
 * The row lives beside the checkout's fences and no checkout reads it.
 */
export function holdNamed(db: Database, name: "caps" | "categories" | "days" | "facets" | "media" | "tax"): SQLiteBatchItem {
  return hold(db.insert(checkoutFences).values({ scope: `hold:${name}`, revision: 1 })
    .onConflictDoUpdate({ target: checkoutFences.scope, set: { revision: sql`${checkoutFences.revision}` } }) as unknown as SQLiteBatchItem);
}

/**
 * Type-safe wrapper around D1's db.batch() that centralises the dynamic batch cast.
 * Drizzle's D1 batch() has an overly narrow tuple type that doesn't accept
 * dynamically-built statement arrays. This wrapper contains the single cast.
 * It also leaves the holds out where the database needs none (`holdRows`).
 */
export async function safeBatch<T extends readonly SQLiteBatchItem[]>(
  db: Database,
  statements: T,
): Promise<BatchResponse<T>> {
  if (registeredSnapshotWrites(db) || !statements.some((statement) => holds.has(statement))) return sendBatch(db, statements);
  const kept = statements.filter((statement) => !holds.has(statement));
  const results = kept.length === 0 ? [] : await batchAsWritten.run(statements, () => sendBatch(db, kept)) as unknown as unknown[];
  let next = 0;
  return statements.map((statement) => holds.has(statement) ? [] : results[next++]) as unknown as BatchResponse<T>;
}

function sendBatch<T extends readonly SQLiteBatchItem[]>(
  db: Database,
  statements: T,
): Promise<BatchResponse<T>> {
  const batch = db as DynamicBatchDatabase;
  const held = heldCacheClock.getStore();
  const postgres = held !== undefined && registeredDatabaseProvider(db) === "postgres";
  if (!held || (postgres && !held.coarse) || !statements.some(writes)) return batch.batch(statements);
  const start = db.update(cacheClock).set({ held: 1, ...(held.coarse ? { coarse: 1 } : {}) }).where(eq(cacheClock.id, 1));
  const release = db.update(cacheClock).set({
    held: 0,
    ...(held.coarse ? { coarse: 0 } : {}),
    ...(postgres ? {} : { seq: sql`max("seq", coalesce((SELECT max("cache_dep"."seq") FROM "cache_dep"), 0))` }),
  }).where(eq(cacheClock.id, 1));
  return batch.batch([start, ...statements, release] as unknown as T)
    .then((results) => (results as unknown as unknown[]).slice(1, -1) as unknown as BatchResponse<T>);
}

/**
 * Builds a parameterized, provider-neutral guard for an atomic batch. It says
 * what is true when it runs: it stays true until the commit only for rows the
 * batch wrote or held before it (`holdRows`).
 * The success and failure branches are both numeric so PostgreSQL can resolve
 * the CASE type before execution. A false condition uses SQLite's invalid JSON
 * path sentinel, which the PostgreSQL compiler rewrites to the typed VOLATILE
 * `scalius_compat.fail_bigint()` function. Callers provide only the boolean
 * domain predicate; dialect-sensitive failure construction stays here. Each
 * adapter maps the failure to a `DatabaseError` of kind `guard` naming the
 * marker (errors.ts): test it with `isBatchGuardError`.
 */
export function buildBatchGuard(
  db: Database,
  successCondition: SQL,
  marker: string,
): SQLiteBatchItem {
  return db
    .select({ batchGuard: batchGuardedInteger(successCondition, sql`1`, marker) })
    .from(sql`(SELECT 1) AS batch_guard_source`);
}

/**
 * The same guard as an integer value: `value` while the condition holds, else
 * the batch fails naming the marker. An update that must find its row as it
 * was read sets a column to it, one statement instead of a guard before it.
 */
export function batchGuardedInteger(successCondition: SQL, value: SQL, marker: string): SQL<number> {
  // A guard is often named by the error code it becomes (`brand_revision_conflict`);
  // the SQL sentinel always spells it upper-case, so it stays distinct in any error text.
  const failureMarker = marker.toUpperCase();
  if (!BATCH_GUARD_MARKER.test(failureMarker)) {
    throw new Error("Batch guard failure markers must be uppercase identifiers.");
  }
  const failureSentinel = sql.raw(
    `json_extract('{}', '${failureMarker}')`,
  );
  return sql<number>`CASE WHEN ${successCondition} THEN ${value} ELSE ${failureSentinel} END`;
}

// D1 accepts at most 100 bound parameters per statement. Keep one slot in
// reserve for future surrounding predicates/expressions and size multi-row
// inserts from their conservative per-row parameter count.
const D1_SAFE_BOUND_PARAMETER_LIMIT = 99;

/**
 * The most ids one statement binds in an `IN (...)` list: room under D1's 100
 * bound parameters for the rest of the statement.
 */
export const D1_ID_CHUNK_SIZE = 90;

/**
 * Consecutive slices of at most `size` values (default {@link D1_ID_CHUNK_SIZE}):
 * the one way core splits id lists for bounded reads and rows for bounded
 * writes. Callers run the slices' statements sequentially or in bounded waves.
 */
export function chunkForD1<T>(values: readonly T[], size: number = D1_ID_CHUNK_SIZE): T[][] {
  if (!Number.isSafeInteger(size) || size < 1) {
    throw new RangeError("chunk size must be a positive integer");
  }
  const chunks: T[][] = [];
  for (let offset = 0; offset < values.length; offset += size) {
    chunks.push(values.slice(offset, offset + size));
  }
  return chunks;
}

/** Rows of a multi-row insert, as many per statement as their bound parameters allow. */
export function chunkRowsForD1<T>(
  rows: readonly T[],
  parametersPerRow: number,
): T[][] {
  if (!Number.isSafeInteger(parametersPerRow) || parametersPerRow < 1) {
    throw new RangeError("parametersPerRow must be a positive integer");
  }
  return chunkForD1(rows, Math.max(1, Math.floor(D1_SAFE_BOUND_PARAMETER_LIMIT / parametersPerRow)));
}

/**
 * Size inserts from compiled rows, including defaults Drizzle binds on the
 * caller's behalf. Compile each row so optional values with different binding
 * shapes remain safe. The callback builds a statement without executing it;
 * include any conflict clauses, whose fixed bindings are counted conservatively.
 */
export function chunkInsertRowsForD1<T>(
  rows: readonly T[],
  compileRow: (row: T) => { toSQL(): { params: readonly unknown[] } },
): T[][] {
  if (rows.length === 0) return [];
  let parametersPerRow = 1;
  for (const row of rows) {
    parametersPerRow = Math.max(parametersPerRow, compileRow(row).toSQL().params.length);
  }
  if (parametersPerRow > 100) throw new RangeError("One insert row exceeds D1's 100-parameter limit");
  return chunkRowsForD1(rows, parametersPerRow);
}

/**
 * The rows a batch wrote as D1 reports them (`meta.rows_written`: triggers
 * and FTS5's own pages included), or null when a result does not say
 * (another provider): the caller then uses its own estimate.
 */
export function reportedRowsWritten(results: unknown): number | null {
  if (!Array.isArray(results)) return null;
  let rows = 0;
  for (const result of results) {
    const written = (result as { meta?: { rows_written?: unknown } } | null)?.meta?.rows_written;
    if (typeof written !== "number") return null;
    rows += written;
  }
  return rows;
}
