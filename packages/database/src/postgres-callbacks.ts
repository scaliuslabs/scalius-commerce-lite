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
import type { PostgresConnection, PostgresFullResult } from "./postgres-connection";
import { createStatementNames, type StatementNames } from "./postgres-statement-names";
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
/** A write waits this long for a row, then fails with nothing saved: one stuck writer never holds a queue of others. */
const LOCK_TIMEOUT_SQL = "SET LOCAL lock_timeout = '5s'";

/** A kept plan's columns have changed since (a `SELECT *` of a table that gained one). */
const PLAN_IS_OLD = "0A000";
/** The server does not know the name, or knows it from somebody else: a pooler that hands connections around keeps no names. */
const NAMES_ARE_LOST = new Set(["26000", "42P05"]);
/** Kept for the whole process: a name follows from the statement's text alone, never from a value or a database. */
const processNames = createStatementNames();
/** A statement the server can prepare: one command that reads or writes rows. */
const isPreparable = (text: string) => /^\s*(?:select|with|insert|update|delete)\b/i.test(text) && !text.includes(";");

type QueryMethod = "run" | "all" | "values" | "get";

export interface PostgresAdapterOptions {
  maxSerializationAttempts?: number;
  sleep?: (delayMs: number) => Promise<void>;
  random?: () => number;
  /** Which statements get a name; the process's own memory by default. */
  names?: StatementNames;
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
 * Adapt a PostgreSQL connection to the common SQLite Drizzle surface used by
 * D1 and Turso. A read is sent as a read, and a batch of them uses one
 * repeatable-read snapshot. A write runs at REPEATABLE READ and again when its row changed
 * meanwhile, or, where it writes a row that strangers write at the same moment,
 * at READ COMMITTED, where it waits (waiting-writes.ts). Neither remembers what
 * it read, so writes of different rows never refuse each other; what a batch
 * decides on without writing it, it holds (`holdRows`). Every failure leaves as a
 * `DatabaseError` mapped from its SQLSTATE (errors.ts).
 */
export function postgresCallbacks(
  connection: PostgresConnection,
  options: PostgresAdapterOptions = {},
): RemoteDatabaseCallbacks {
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

  const names = options.names ?? processNames;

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

  /** One transaction of these statements; a write's first says how long it waits for a row. */
  const transact = async (statements: ReadonlyArray<Pick<CompiledBatchStatement, "sql" | "params">>, mode: OperationMode): Promise<PostgresFullResult[]> => {
    const how = { isolation: ISOLATION[mode], readOnly: mode === "read" };
    const plain = [...(how.readOnly ? [] : [{ sql: LOCK_TIMEOUT_SQL, params: [] }]), ...statements].map(({ sql: text, params: values }) => ({ text, values }));
    const named = plain.map((statement) => ({ ...statement, name: isPreparable(statement.text) ? names.of(statement.text) : undefined }));
    let results: PostgresFullResult[];
    try {
      results = await connection.run(named, how);
    } catch (error) {
      const code = postgresDatabaseError(error).code ?? "";
      const lost = NAMES_ARE_LOST.has(code);
      if ((!lost && code !== PLAN_IS_OLD) || named.every(({ name }) => name === undefined)) throw error;
      if (lost) names.stop();
      else names.drop(named.flatMap(({ text, name }) => name === undefined ? [] : [text]));
      // The refused transaction saved nothing.
      results = await connection.run(plain, how);
    }
    if (results.length !== plain.length) throw new Error("PostgreSQL returned an unexpected result count.");
    return results.slice(plain.length - statements.length);
  };

  const executeOne = async (...[sql, params, method]: Parameters<AsyncRemoteCallback>) => {
    observeStatement(sql, params);
    const statement = compilePostgresStatement(sql, params);
    const normalizedParams = normalizePostgresParameters(params);
    const mode = statement.readOnly ? "read" : waitsForRows([sql]) ? "waiting" : "snapshot";
    const execute = (): Promise<PostgresFullResult> => countDatabaseCall(savesChange(sql), async () => {
      try {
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
