// The whole PostgreSQL adapter, for scripts and tests. The Worker loads its
// parts one by one (`getDb`, client.ts): a store uses one transport, and the
// other is a third to a half of this.
import { postgresCallbacks, type PostgresAdapterOptions, type PostgresHttpConnection } from "./postgres-callbacks";
import { connectNativePostgres } from "./postgres-native";
import { connectNeonPostgres } from "./postgres-neon";
import { remoteDatabase } from "./remote-raw-rows";
import type { Database } from "./types";

export * from "./postgres-callbacks";
export * from "./postgres-native";
export * from "./postgres-neon";

/** Select Neon's one-shot HTTP transport when its managed endpoint is present. */
export function connectPostgres(
  connectionString: string,
): PostgresHttpConnection {
  const hostname = new URL(connectionString).hostname.toLowerCase();
  return hostname.endsWith(".neon.tech")
    ? connectNeonPostgres(connectionString)
    : connectNativePostgres(connectionString);
}

/** A client whose driver is loaded already; `getDb` loads it with the first query. */
export function createPostgresDatabase(
  connectionString: string,
  options: PostgresAdapterOptions,
): Database {
  return remoteDatabase("postgres", postgresCallbacks(connectionString, options));
}
