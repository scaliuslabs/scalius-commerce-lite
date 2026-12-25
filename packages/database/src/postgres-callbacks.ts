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

/**
 * Concurrent checkouts serialize on PostgreSQL (each takes the next order
 * number, and SERIALIZABLE's page-level read locks make writers that append
 * to the same index pages conflict), so under contention a batch can lose
 * several rounds in a row. The budget is 1.4 to 2.8 s of capped, jittered
 * waiting: 16 concurrent checkouts queue through on a laptop with about 2% left
 * over, which the API answers 503 (retry-safe) instead of 500.
 */
const DEFAULT_SERIALIZATION_ATTEMPTS = 32;
const SERIALIZATION_RETRY_BASE_DELAY_MS = 2;
const SERIALIZATION_RETRY_MAX_DELAY_MS = 50;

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
    mode: "read" | "serializable";
    statementCount: number;
    durationMs: number;
    success: boolean;
  }) => void;
}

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
  for (let attempt = 0; attempt < options.maxSerializationAttempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      const mapped = databaseError(error);
      if (
        mapped?.kind !== "write_conflict"
        || attempt + 1 >= options.maxSerializationAttempts
      ) {
        throw error;
      }
      const code = mapped.code ?? "40001";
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
 * Adapt Neon HTTP's one-shot PostgreSQL transactions to the common SQLite
 * Drizzle surface used by D1 and Turso. Every write is SERIALIZABLE and retries
 * only write conflicts (SQLSTATE 40001 and 40P01); every failure leaves as a
 * `DatabaseError` mapped from its SQLSTATE (errors.ts). Read batches use one
 * repeatable-read snapshot.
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
    mode: "read" | "serializable",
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

  const executeOne = async (...[sql, params, method]: Parameters<AsyncRemoteCallback>) => {
    observeStatement(sql, params);
    const statement = compilePostgresStatement(sql, params);
    const normalizedParams = normalizePostgresParameters(params);
    const mode = statement.readOnly ? "read" : "serializable";
    const execute = (): Promise<PostgresFullResult> => countDatabaseCall(savesChange(sql), async () => {
      let results: PostgresFullResult[];
      try {
        const query = connection.query(statement.sql, normalizedParams);
        if (statement.readOnly) return await query;
        results = await connection.transaction([query], {
          arrayMode: true,
          fullResults: true,
          isolationLevel: "Serializable",
          readOnly: false,
        });
      } catch (error) {
        throw postgresDatabaseError(error);
      }
      const result = results[0];
      if (!result || results.length !== 1) {
        throw new Error("PostgreSQL returned an unexpected result count.");
      }
      return result;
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
    const readOnly = compiled.every((statement) => statement.readOnly);
    const execute = (): Promise<PostgresFullResult[]> => countDatabaseCall(statements.some((statement) => savesChange(statement.sql)), async () => {
      try {
        return await connection.transaction(
          compiled.map((statement) => connection.query(statement.sql, statement.params)),
          {
            arrayMode: true,
            fullResults: true,
            isolationLevel: readOnly ? "RepeatableRead" : "Serializable",
            readOnly,
          },
        );
      } catch (error) {
        throw postgresDatabaseError(error);
      }
    });
    const results = await observe(
      "batch",
      readOnly ? "read" : "serializable",
      statements.length,
      () => readOnly ? execute() : withSerializationRetry(execute, retryOptions),
    );
    if (results.length !== compiled.length) {
      throw new Error("PostgreSQL returned an unexpected atomic batch result count.");
    }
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
