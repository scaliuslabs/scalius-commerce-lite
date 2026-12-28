import * as schema from "./schema";
import { sql, type SQL } from "drizzle-orm";
import { readWorkerVersion } from "@scalius/shared/cache-generation";
import { FIRST_ORDER_NUMBER } from "@scalius/shared/order-utils";
import { createD1Database } from "./d1-adapter";
export { withD1Errors } from "./d1-adapter";
import {
  registerDatabaseVersion,
  registeredDatabaseProvider,
  registerSnapshotWrites,
  resolveDatabaseConfiguration,
  type DatabaseConfiguration,
  type DatabaseEnvironment,
  type DatabaseProvider,
} from "./provider";
import { remoteDatabase, type RemoteDatabaseCallbacks } from "./remote-raw-rows";
import type { Database } from "./types";

export type { Database } from "./types";
export type {
  DatabaseConfiguration,
  DatabaseEnvironment,
  DatabaseProvider,
} from "./provider";
export {
  databaseVersion,
  getDatabaseProviderCapabilities,
  parseTursoDatabaseUrl,
  resolveDatabaseConfiguration,
} from "./provider";

/**
 * A Turso or PostgreSQL client whose driver loads with its first query, so an
 * isolate compiles only the driver of the database its store uses.
 */
function whenFirstQueried(provider: "turso" | "postgres", load: () => Promise<RemoteDatabaseCallbacks>): Database {
  let driver: Promise<RemoteDatabaseCallbacks> | undefined;
  const loaded = () => (driver ??= load());
  return remoteDatabase(provider, {
    executeOne: async (...call) => (await loaded()).executeOne(...call),
    executeBatch: async (...call) => (await loaded()).executeBatch(...call),
  });
}

/**
 * Compose a database client for the current request or Worker event.
 *
 * D1 remains the default. Complete Turso or PostgreSQL credentials, or a
 * connection the host hands over, select the corresponding adapter unless
 * DATABASE_PROVIDER explicitly pins one provider.
 */
export function getDb(env?: DatabaseEnvironment): Database {
  return registerDatabaseVersion(connectDatabase(resolveDatabaseConfiguration(env)), readWorkerVersion(env));
}

function connectDatabase(config: DatabaseConfiguration): Database {

  if (config.provider === "turso") {
    const { url, authToken, writeBatchMode } = config;
    return registerSnapshotWrites(whenFirstQueried("turso", async () => (await import("./turso-adapter")).tursoCallbacks({ url, authToken }, { writeBatchMode })), writeBatchMode === "concurrent");
  }

  if (config.provider === "postgres") {
    return whenFirstQueried("postgres", async () => {
      const [{ postgresCallbacks }, connect] = await Promise.all([
        import("./postgres-callbacks"),
        config.transport === "given"
          ? () => config.connection
          : config.transport === "neon-http"
            ? import("./postgres-neon").then((driver) => () => driver.connectNeonPostgres(config.connectionString))
            : import("./postgres-native").then((driver) => () => driver.connectNativePostgres(config.connectionString)),
      ]);
      return postgresCallbacks(connect());
    });
  }

  return createD1Database(config.binding);
}

/**
 * Read immutable provider metadata for a composed database client. Unregistered
 * test doubles retain the D1/FTS5 behavior used by existing unit tests.
 */
export function getDatabaseProviderForClient(
  database: Database,
): DatabaseProvider {
  return registeredDatabaseProvider(database as object);
}

/** Allocate inside the order INSERT; PostgreSQL sequences may leave gaps on rollback. */
export function nextOrderNumberSql(database: Database): SQL<number> {
  if (getDatabaseProviderForClient(database) === "postgres") {
    return sql<number>`scalius_compat.next_order_number()`;
  }
  return sql<number>`(SELECT coalesce(max("order_number"), ${FIRST_ORDER_NUMBER - 1}) + 1 FROM "orders")`;
}

export { schema };
export {
  batchGuardedInteger,
  buildBatchGuard,
  chunkForD1,
  chunkInsertRowsForD1,
  chunkRowsForD1,
  D1_ID_CHUNK_SIZE,
  reportedRowsWritten,
  safeBatch,
  holdCacheClock,
  holdNamed,
  holdRow,
  holdRows,
  holdRowsWhere,
} from "./batch-helper";
export { PASS_OVER_TAKEN_ROWS } from "./waiting-writes";
export {
  CONSTRAINT_KINDS,
  DatabaseError,
  databaseError,
  isBatchGuardError,
  isDatabaseError,
  type DatabaseErrorKind,
} from "./errors";
