import { registerSnapshotWrites } from "./provider";
import {
  connect,
  type BatchStatement,
  type Config as TursoConnectionConfig,
} from "@tursodatabase/serverless";
import type { AsyncBatchRemoteCallback, AsyncRemoteCallback } from "drizzle-orm/sqlite-proxy";
import { countDatabaseCall, observeStatement, savesChange } from "./read-observer";
import { remoteDatabase, type RemoteDatabaseCallbacks } from "./remote-raw-rows";
import type { Database } from "./types";
import { databaseError, type DatabaseError, expressionIndexKey, indexNamed, refuseNulValues, sqliteDatabaseError, withConstraint } from "./errors";

const DEFAULT_CONFLICT_ATTEMPTS = 8;
const CONFLICT_RETRY_BASE_DELAY_MS = 2;
export const TURSO_DEFAULT_QUERY_TIMEOUT_MS = 15_000;

type TursoWriteBatchMode = "immediate" | "concurrent";

interface TursoBatchResult {
  columns?: string[];
  rows?: unknown[];
  rowsAffected?: number;
}

export interface TursoConnection {
  batch(
    statements: BatchStatement[],
    options?: { mode?: string; raw?: boolean },
  ): Promise<TursoBatchResult[]>;
}

export interface TursoAdapterOptions {
  connect?: (config: TursoConnectionConfig) => TursoConnection;
  maxConflictAttempts?: number;
  sleep?: (delayMs: number) => Promise<void>;
  random?: () => number;
  onConflictRetry?: (retry: { attempt: number; delayMs: number }) => void;
  /**
   * Immediate is the stable hosted default. Concurrent remains an explicit
   * opt-in for a TursoDB target whose own workload benchmark proves it faster.
   */
  writeBatchMode?: TursoWriteBatchMode;
  onOperation?: (operation: {
    kind: "statement" | "batch";
    mode: "autocommit" | "read" | TursoWriteBatchMode;
    statementCount: number;
    durationMs: number;
    success: boolean;
  }) => void;
}

interface TursoConflictRetryOptions {
  maxConflictAttempts?: number;
  sleep?: (delayMs: number) => Promise<void>;
  random?: () => number;
  onConflictRetry?: (retry: { attempt: number; delayMs: number }) => void;
}

function tursoErrorDescription(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

function isTursoSqlInputError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; message?: unknown };
  return candidate.code === "SQL_INPUT_ERROR" || (
    typeof candidate.message === "string" &&
    /(?:parse error|ambiguous column|sql input)/i.test(candidate.message)
  );
}

async function findRejectedBatchStatement(
  connection: TursoConnection,
  statements: BatchStatement[],
): Promise<{ index: number; error: unknown } | null> {
  for (let index = 0; index < statements.length; index += 1) {
    const statement = statements[index]!;
    try {
      // EXPLAIN parses the statement and every trigger it can invoke without
      // executing application writes or exposing bound values in diagnostics.
      const explainStatement: BatchStatement = typeof statement === "string"
        ? `EXPLAIN ${statement}`
        : { sql: `EXPLAIN ${statement.sql}`, args: statement.args };
      await connection.batch(
        [explainStatement],
        { raw: true },
      );
    } catch (error) {
      return { index, error };
    }
  }
  return null;
}

/**
 * The engine's failure as a DatabaseError; an expression index named by its
 * key is looked up by name (one schema read, on this failure path only).
 */
async function tursoDatabaseError(connection: TursoConnection, error: unknown): Promise<DatabaseError> {
  const mapped = sqliteDatabaseError(error, "turso");
  const expression = expressionIndexKey(mapped);
  if (!expression) return mapped;
  try {
    const [result] = await connection.batch(
      [{ sql: "SELECT name, sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = ?", args: [expression.table] }],
      { raw: true },
    );
    const indexes = (result?.rows ?? []).map((row) => {
      const [name, sql] = row as [unknown, unknown];
      return { name: String(name), sql: typeof sql === "string" ? sql : null };
    });
    const name = indexNamed(expression.key, indexes);
    return name ? withConstraint(mapped, name) : mapped;
  } catch {
    return mapped;
  }
}

function defaultSleep(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

async function retryTursoConflicts<T>(
  operation: () => Promise<T>,
  options: TursoConflictRetryOptions = {},
): Promise<T> {
  const maxConflictAttempts = options.maxConflictAttempts
    ?? DEFAULT_CONFLICT_ATTEMPTS;
  if (!Number.isSafeInteger(maxConflictAttempts) || maxConflictAttempts < 1) {
    throw new Error("Turso maxConflictAttempts must be a positive safe integer.");
  }
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;
  let lastError: unknown;

  for (let attempt = 0; attempt < maxConflictAttempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (databaseError(error)?.kind !== "write_conflict" || attempt + 1 >= maxConflictAttempts) {
        throw error;
      }

      const exponentialDelay = CONFLICT_RETRY_BASE_DELAY_MS * 2 ** attempt;
      const jitter = Math.floor(random() * exponentialDelay);
      const delayMs = exponentialDelay + jitter;
      options.onConflictRetry?.({ attempt: attempt + 1, delayMs });
      await sleep(delayMs);
    }
  }

  throw lastError;
}

function requireSingleResult(results: TursoBatchResult[]): TursoBatchResult {
  const result = results[0];
  if (!result || results.length !== 1) {
    throw new Error("Turso returned an unexpected result count for one statement.");
  }
  return result;
}

function isReadOnlyBatchStatement(sqlText: string): boolean {
  // Stay deliberately conservative: a Drizzle write with RETURNING is
  // reported as an `all` method, so callback methods alone cannot distinguish
  // reads from writes. Unknown forms (including WITH) keep the write-capable
  // transaction mode rather than risking a write inside a read transaction.
  return /^\s*(?:select\b|explain(?:\s+query\s+plan)?\s+select\b)/i.test(sqlText);
}

/**
 * Adapt the stable fetch-only Turso client to Drizzle's stable remote SQLite
 * driver. Single statements stay one HTTP request. Read-only Drizzle batches
 * use one consistent read transaction; write-capable batches use one atomic
 * request. Hosted targets default to BEGIN IMMEDIATE because it is the stable
 * low-overhead mode; BEGIN CONCURRENT is available only after target-specific
 * load proof. Both modes retry only write conflicts: the engine's busy,
 * locked or MVCC conflict refusals, mapped to a `DatabaseError` here (errors.ts).
 */
export function tursoCallbacks(
  config: TursoConnectionConfig,
  options: TursoAdapterOptions = {},
): RemoteDatabaseCallbacks {
  const connectToTurso: (config: TursoConnectionConfig) => TursoConnection =
    options.connect ?? connect;
  const connection: TursoConnection = connectToTurso({
    ...config,
    defaultQueryTimeout: config.defaultQueryTimeout
      ?? TURSO_DEFAULT_QUERY_TIMEOUT_MS,
  });
  const retryOptions = {
    maxConflictAttempts: options.maxConflictAttempts ?? DEFAULT_CONFLICT_ATTEMPTS,
    sleep: options.sleep ?? defaultSleep,
    random: options.random ?? Math.random,
    onConflictRetry: options.onConflictRetry,
  };
  const writeBatchMode = options.writeBatchMode ?? "immediate";

  const executeRemoteBatch = (
    statements: BatchStatement[],
    batchOptions: { mode?: string; raw?: boolean },
    kind: "statement" | "batch",
  ): Promise<TursoBatchResult[]> => countDatabaseCall(statements.some((statement) => savesChange(typeof statement === "string" ? statement : statement.sql)), async () => {
    if (!options.onOperation) {
      try {
        return await connection.batch(statements, batchOptions);
      } catch (error) {
        throw await tursoDatabaseError(connection, error);
      }
    }

    const startedAt = performance.now();
    let success = false;
    try {
      const result = await connection.batch(statements, batchOptions);
      success = true;
      return result;
    } catch (error) {
      throw await tursoDatabaseError(connection, error);
    } finally {
      try {
        options.onOperation({
          kind,
          mode: batchOptions.mode === "read"
            ? "read"
            : batchOptions.mode === "concurrent"
              ? "concurrent"
              : batchOptions.mode === "immediate"
                ? "immediate"
                : "autocommit",
          statementCount: statements.length,
          durationMs: Math.round(performance.now() - startedAt),
          success,
        });
      } catch {
        // Diagnostics must never change database behavior.
      }
    }
  });

  if (!Number.isSafeInteger(retryOptions.maxConflictAttempts) || retryOptions.maxConflictAttempts < 1) {
    throw new Error("Turso maxConflictAttempts must be a positive safe integer.");
  }

  const executeOne = async (...[sql, params, method]: Parameters<AsyncRemoteCallback>) => {
    observeStatement(sql, params);
    refuseNulValues(params, "turso");
    const result = requireSingleResult(
      await retryTursoConflicts(
        () => executeRemoteBatch(
          [{ sql, args: params }],
          { raw: true },
          "statement",
        ),
        retryOptions,
      ),
    );
    const rows = result.rows ?? [];

    if (method === "get") {
      return { rows: rows[0] as never };
    }
    if (method === "run") {
      return {
        rows: [],
        changes: result.rowsAffected ?? 0,
        meta: { changes: result.rowsAffected ?? 0 },
      };
    }
    return { rows, columns: result.columns };
  };

  const executeBatch: AsyncBatchRemoteCallback = async (statements) => {
    const batchStatements = statements.map(({ sql, params }) => {
      observeStatement(sql, params);
      refuseNulValues(params, "turso");
      return { sql, args: params };
    });
    const batchMode = statements.every(({ sql }) => isReadOnlyBatchStatement(sql))
      ? "read"
      : writeBatchMode;
    let results: TursoBatchResult[];
    try {
      results = await retryTursoConflicts(
        () => executeRemoteBatch(
          batchStatements,
          { mode: batchMode, raw: true },
          "batch",
        ),
        retryOptions,
      );
    } catch (error) {
      if (databaseError(error)?.kind === "unknown" && isTursoSqlInputError(error)) {
        const rejected = await findRejectedBatchStatement(connection, batchStatements);
        if (rejected) {
          throw new Error(
            `Turso rejected atomic batch statement ${rejected.index + 1}: ${tursoErrorDescription(rejected.error)}`,
            { cause: error },
          );
        }
      }
      throw error;
    }

    if (results.length !== statements.length) {
      throw new Error("Turso returned an unexpected result count for an atomic batch.");
    }

    return results.map((result) => ({
      rows: result.rows ?? [],
      columns: result.columns,
      changes: result.rowsAffected ?? 0,
      meta: { changes: result.rowsAffected ?? 0 },
    }));
  };

  return { executeOne, executeBatch };
}

/** A client whose driver is loaded already; `getDb` loads it with the first query. */
export function createTursoDatabase(
  config: TursoConnectionConfig,
  options: TursoAdapterOptions = {},
): Database {
  return registerSnapshotWrites(remoteDatabase("turso", tursoCallbacks(config, options)), options.writeBatchMode === "concurrent");
}
