import type { AsyncBatchRemoteCallback, AsyncRemoteCallback } from "drizzle-orm/sqlite-proxy";

import { countDatabaseCall, observeStatement, savesChange } from "./read-observer";
import type { RemoteDatabaseCallbacks } from "./remote-raw-rows";
import {
  compilePostgresJsonEachRowCounts,
  compileSqliteStatementForPostgres,
  normalizePostgresParameters,
  normalizePostgresResultRows,
} from "./postgres-sqlite-profile";
import { databaseError, postgresDatabaseError } from "./errors";
import { whenNeeded } from "./postgres-when-needed";
import { waitsForRows } from "./waiting-writes";

/**
 * How often a write that lost its row to another one runs again. Rows that many
 * write at once are waited for instead (waiting-writes.ts), so more than one
 * more run is rare. The budget is 1.4 to 2.8 s of capped, jittered waiting; what
 * is left after it the API answers 503 (retry-safe).
 */
const DEFAULT_SERIALIZATION_ATTEMPTS = 32;
const SERIALIZATION_RETRY_BASE_DELAY_MS = 2;
const SERIALIZATION_RETRY_MAX_DELAY_MS = 50;
/** What a run again can answer otherwise: its row changed (40001), or two writes waited for each other (40P01). Not a wait that took too long (55P03): the next would be as long. */
const RUN_AGAIN = new Set(["40001", "40P01"]);
/** A batch that waits does so this long for a row, then fails with nothing saved: one stuck writer never holds a queue of others. */
const LOCK_TIMEOUT_SQL = "SET LOCAL lock_timeout = '5s'";

type QueryMethod = "run" | "all" | "values" | "get";

export interface PostgresResultField {
  name?: string;
  dataTypeID: number;
}

export interface PostgresFullResult {
  rows: unknown[][];
  fields: PostgresResultField[];
}

export type PostgresQuery = PromiseLike<PostgresFullResult>;

export interface PostgresHttpConnection {
  query(
    sql: string,
    params: readonly unknown[],
  ): PostgresQuery;
  transaction(
    queries: PostgresQuery[],
    options: {
      arrayMode: true;
      fullResults: true;
      isolationLevel: "ReadCommitted" | "RepeatableRead" | "Serializable";
      readOnly: boolean;
    },
  ): Promise<PostgresFullResult[]>;
}

export interface PostgresAdapterOptions {
  connect: (connectionString: string) => PostgresHttpConnection;
  maxSerializationAttempts?: number;
  sleep?: (delayMs: number) => Promise<void>;
  random?: () => number;
  onSerializationRetry?: (retry: {
    attempt: number;
    delayMs: number;
    code: string;
  }) => void;
  onOperation?: (operation: {
    kind: "statement" | "batch";
    mode: OperationMode;
    statementCount: number;
    durationMs: number;
    success: boolean;
  }) => void;
}

/** A read, a write that fails and runs again when its row changed meanwhile, or one that waits for its rows. */
type OperationMode = "read" | "snapshot" | "waiting";
const ISOLATION = { read: "RepeatableRead", snapshot: "RepeatableRead", waiting: "ReadCommitted" } as const;

interface CompiledBatchStatement {
  sql: string;
  params: readonly unknown[];
  method: QueryMethod;
  readOnly: boolean;
  capturesChanges: boolean;
}

function defaultSleep(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

async function withSerializationRetry<T>(
  operation: () => Promise<T>,
  options: Required<Pick<
    PostgresAdapterOptions,
    "maxSerializationAttempts" | "sleep" | "random"
  >> & Pick<PostgresAdapterOptions, "onSerializationRetry">,
): Promise<T> {
  let lastError: unknown;
  let duplicateSeen = false;
  for (let attempt = 0; attempt < options.maxSerializationAttempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      const code = databaseError(error)?.code ?? "";
      if (code === "23505" && !duplicateSeen) {
        // The write looked for a row, found none and met another writer's: a second look finds it, and the
        // batch's own guard answers. A duplicate that was there all along fails again the same way.
        duplicateSeen = true;
        continue;
      }
      if (!RUN_AGAIN.has(code) || attempt + 1 >= options.maxSerializationAttempts) throw error;
      const exponentialDelay = Math.min(SERIALIZATION_RETRY_BASE_DELAY_MS * 2 ** attempt, SERIALIZATION_RETRY_MAX_DELAY_MS);
      const delayMs = exponentialDelay + Math.floor(options.random() * exponentialDelay);
      options.onSerializationRetry?.({ attempt: attempt + 1, delayMs, code });
      await options.sleep(delayMs);
    }
  }
  throw lastError;
}

function hasChangesCall(sql: string): boolean {
  return /\bchanges\s*\(/i.test(sql);
}

function wrapMutationToCaptureChanges(sql: string): string {
  const statement = sql.trim().replace(/;\s*$/, "");
  if (!/^(?:insert|update|delete)\b/i.test(statement)) {
    throw new Error("changes() must follow an INSERT, UPDATE, or DELETE statement.");
  }
  if (/\breturning\b/i.test(statement)) {
    throw new Error("changes() capture does not support a preceding RETURNING statement.");
  }
  return `WITH scalius_mutation AS (${statement} RETURNING 1), `
    + "scalius_change_count AS (SELECT count(*)::bigint AS value FROM scalius_mutation) "
    + "SELECT set_config('scalius.changes', value::text, true), "
    + "value AS __scalius_changes FROM scalius_change_count";
}

/** One SQLite-profile statement in PostgreSQL syntax, its JSON lookup sets sized by their bound values. */
export function compilePostgresStatement(sql: string, params: readonly unknown[]) {
  const statement = compileSqliteStatementForPostgres(sql, params);
  return { ...statement, sql: compilePostgresJsonEachRowCounts(statement.sql, params) };
}

function compileBatchStatements(
  statements: Parameters<AsyncBatchRemoteCallback>[0],
): CompiledBatchStatement[] {
  const compiled: CompiledBatchStatement[] = statements.map(({ sql, params, method }) => {
    const statement = compilePostgresStatement(sql, params);
    return {
      sql: statement.sql,
      params: normalizePostgresParameters(params),
      method,
      readOnly: statement.readOnly,
      capturesChanges: false,
    };
  });

  for (let index = 0; index < statements.length; index += 1) {
    if (!hasChangesCall(statements[index]!.sql)) continue;
    const previous = compiled[index - 1];
    if (!previous) throw new Error("changes() cannot be the first PostgreSQL batch statement.");
    previous.sql = wrapMutationToCaptureChanges(previous.sql);
    previous.readOnly = false;
    previous.capturesChanges = true;
  }
  for (let index = 1; index < compiled.length; index += 1) {
    const asked = whenNeeded(compiled[index - 1]!, compiled[index]!);
    if (asked) asked.forEach((statement, at) => Object.assign(compiled[index - 1 + at]!, statement));
  }
  return compiled;
}

function resultRows(result: PostgresFullResult): unknown[][] {
  return normalizePostgresResultRows(
    result.rows as unknown[][],
    result.fields,
  );
}

function remoteRows(
  result: PostgresFullResult,
  method: QueryMethod,
  capturesChanges = false,
): unknown {
  const rows = resultRows(result);
  if (capturesChanges || method === "run") return [];
  if (method === "get") return rows[0];
  return rows;
}

function remoteBatchRows(
  result: PostgresFullResult,
  method: QueryMethod,
  capturesChanges = false,
): unknown[][] {
  if (capturesChanges || method === "run") return [];
  return resultRows(result);
}

/**
 * Adapt Neon HTTP's one-shot PostgreSQL transactions to the common SQLite
 * Drizzle surface used by D1 and Turso. Read batches use one repeatable-read
 * snapshot. A write runs at REPEATABLE READ and again when its row changed
 * meanwhile, or, where it writes a row that strangers write at the same moment,
 * at READ COMMITTED, where it waits (waiting-writes.ts). Neither remembers what
 * it read, so writes of different rows never refuse each other; what a batch
 * decides on without writing it, it holds (`holdRows`). Every failure leaves as a
 * `DatabaseError` mapped from its SQLSTATE (errors.ts).
 */
export function postgresCallbacks(
  connectionString: string,
  options: PostgresAdapterOptions,
): RemoteDatabaseCallbacks {
  const connection = options.connect(connectionString);
  const retryOptions = {
    maxSerializationAttempts:
      options.maxSerializationAttempts ?? DEFAULT_SERIALIZATION_ATTEMPTS,
    sleep: options.sleep ?? defaultSleep,
    random: options.random ?? Math.random,
    onSerializationRetry: options.onSerializationRetry,
  };
  if (
    !Number.isSafeInteger(retryOptions.maxSerializationAttempts)
    || retryOptions.maxSerializationAttempts < 1
  ) {
    throw new Error("PostgreSQL maxSerializationAttempts must be a positive safe integer.");
  }

  const observe = async <T>(
    kind: "statement" | "batch",
    mode: OperationMode,
    statementCount: number,
    operation: () => Promise<T>,
  ): Promise<T> => {
    if (!options.onOperation) return operation();
    const startedAt = performance.now();
    let success = false;
    try {
      const result = await operation();
      success = true;
      return result;
    } finally {
      try {
        options.onOperation({
          kind,
          mode,
          statementCount,
          durationMs: Math.round(performance.now() - startedAt),
          success,
        });
      } catch {
        // Diagnostics must never change database behavior.
      }
    }
  };

  /**
   * One transaction of these statements; one that waits for its rows says first how long. A write alone that waits is its
   * own transaction, at the level PostgreSQL gives it: one trip, not two.
   */
  const transact = async (statements: ReadonlyArray<Pick<CompiledBatchStatement, "sql" | "params">>, mode: OperationMode): Promise<PostgresFullResult[]> => {
    if (mode === "waiting" && statements.length === 1) return [await connection.query(statements[0]!.sql, statements[0]!.params)];
    const before = mode === "waiting" ? [connection.query(LOCK_TIMEOUT_SQL, [])] : [];
    const results = await connection.transaction(
      [...before, ...statements.map((statement) => connection.query(statement.sql, statement.params))],
      { arrayMode: true, fullResults: true, isolationLevel: ISOLATION[mode], readOnly: mode === "read" },
    );
    if (results.length !== before.length + statements.length) throw new Error("PostgreSQL returned an unexpected result count.");
    return results.slice(before.length);
  };

  const executeOne = async (...[sql, params, method]: Parameters<AsyncRemoteCallback>) => {
    observeStatement(sql, params);
    const statement = compilePostgresStatement(sql, params);
    const normalizedParams = normalizePostgresParameters(params);
    const mode = statement.readOnly ? "read" : waitsForRows([sql]) ? "waiting" : "snapshot";
    const execute = (): Promise<PostgresFullResult> => countDatabaseCall(savesChange(sql), async () => {
      try {
        if (mode === "read") return await connection.query(statement.sql, normalizedParams);
        return (await transact([{ sql: statement.sql, params: normalizedParams }], mode))[0]!;
      } catch (error) {
        throw postgresDatabaseError(error);
      }
    });
    const result = await observe("statement", mode, 1, () =>
      statement.readOnly
        ? execute()
        : withSerializationRetry(execute, retryOptions));
    return { rows: remoteRows(result, method) as never, columns: result.fields.map((field) => field.name) };
  };

  const executeBatch: AsyncBatchRemoteCallback = async (statements) => {
    if (statements.length === 0) return [];
    for (const statement of statements) observeStatement(statement.sql, statement.params);
    const compiled = compileBatchStatements(statements);
    const mode = compiled.every((statement) => statement.readOnly) ? "read" : waitsForRows(statements.map(({ sql }) => sql)) ? "waiting" : "snapshot";
    const execute = (): Promise<PostgresFullResult[]> => countDatabaseCall(statements.some((statement) => savesChange(statement.sql)), async () => {
      try {
        return await transact(compiled, mode);
      } catch (error) {
        throw postgresDatabaseError(error);
      }
    });
    const results = await observe(
      "batch",
      mode,
      statements.length,
      () => mode === "read" ? execute() : withSerializationRetry(execute, retryOptions),
    );
    return results.map((result, index) => ({
      columns: result.fields.map((field) => field.name),
      rows: remoteBatchRows(
        result,
        compiled[index]!.method,
        compiled[index]!.capturesChanges,
      ),
    }));
  };

  return { executeOne, executeBatch };
}
