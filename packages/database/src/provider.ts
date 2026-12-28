import type { WorkerVersionMetadataEnv } from "@scalius/shared/cache-generation";
import type { PostgresConnection } from "./postgres-connection";

export type DatabaseProvider = "d1" | "turso" | "postgres";

export interface DatabaseProviderCapabilities {
  concurrentWrites: boolean;
  fts5: boolean;
  sqliteDialect: boolean;
  withoutRowid: boolean;
}

const DATABASE_PROVIDER_CAPABILITIES: Record<
  DatabaseProvider,
  DatabaseProviderCapabilities
> = {
  d1: {
    concurrentWrites: false,
    fts5: true,
    sqliteDialect: true,
    withoutRowid: true,
  },
  turso: {
    concurrentWrites: true,
    fts5: false,
    sqliteDialect: true,
    withoutRowid: false,
  },
  postgres: {
    concurrentWrites: true,
    fts5: false,
    sqliteDialect: false,
    withoutRowid: false,
  },
};

export function getDatabaseProviderCapabilities(
  provider: DatabaseProvider,
): DatabaseProviderCapabilities {
  return DATABASE_PROVIDER_CAPABILITIES[provider];
}

const providerByDatabase = new WeakMap<object, DatabaseProvider>();

/**
 * Record which provider a composed client talks to. Each adapter registers the
 * client it builds, so every caller (getDb, scripts, tests) sees the same
 * provider capabilities; an unregistered client is D1.
 */
export function registerDatabaseProvider<T extends object>(database: T, provider: DatabaseProvider): T {
  providerByDatabase.set(database, provider);
  return database;
}

/**
 * The provider a composed client was registered with (D1 when none). A handle
 * derived from a registered client (`Object.create(client)`, such as a
 * scoped-read handle) reports its client's provider.
 */
export function registeredDatabaseProvider(database: object): DatabaseProvider {
  return ofClient(providerByDatabase, database) ?? "d1";
}

/** The nearest entry of a client or of the client it was derived from. */
function ofClient<V>(entries: WeakMap<object, V>, database: object): V | undefined {
  for (let current: object | null = database; current; current = Object.getPrototypeOf(current) as object | null) {
    const entry = entries.get(current);
    if (entry !== undefined) return entry;
  }
  return undefined;
}

const versionByDatabase = new WeakMap<object, string>();

export function registerDatabaseVersion<T extends object>(database: T, version: string | null): T {
  if (version) versionByDatabase.set(database, version);
  return database;
}

/**
 * The Worker version of the `env` a client was made from (`getDb`), or null. Whoever remembers rows of the store
 * from one request to the next keeps them under it, as every cache does, and without it remembers nothing.
 */
export function databaseVersion(database: object): string | null {
  return ofClient(versionByDatabase, database) ?? null;
}

const snapshotWriters = new WeakMap<object, true>();

/**
 * Record a client whose write batches run beside each other (PostgreSQL, and Turso with `write_mode=concurrent`): the
 * engine keeps two batches that write one row apart, not one that read what the other wrote. There a batch holds what
 * it decides on (`holdRows`, batch-helper.ts).
 */
export function registerSnapshotWrites<T extends object>(database: T, snapshot = true): T {
  if (snapshot) snapshotWriters.set(database, true);
  return database;
}

export function registeredSnapshotWrites(database: object): boolean {
  return ofClient(snapshotWriters, database) ?? false;
}

export interface DatabaseEnvironment extends Record<string, unknown>, WorkerVersionMetadataEnv {
  DB?: D1Database;
  HYPERDRIVE?: { connectionString: string };
  /** A host's own way to PostgreSQL: any driver or pool (postgres-connection.ts). */
  POSTGRES_CONNECTION?: PostgresConnection;
  DATABASE_PROVIDER?: unknown;
  TURSO_DATABASE_URL?: unknown;
  TURSO_AUTH_TOKEN?: unknown;
  POSTGRES_DATABASE_URL?: unknown;
}

export type DatabaseConfiguration =
  | {
      provider: "d1";
      binding: D1Database;
    }
  | {
      provider: "turso";
      url: string;
      authToken: string;
      writeBatchMode: "immediate" | "concurrent";
    }
  | {
      provider: "postgres";
      transport: "given";
      connection: PostgresConnection;
    }
  | {
      provider: "postgres";
      connectionString: string;
      transport: "neon-http" | "native";
    };

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** The one query parameter a Turso URL may carry: `write_mode=concurrent` opts a TursoDB target into BEGIN CONCURRENT batches. */
const TURSO_WRITE_MODE_PARAMETER = "write_mode";

/**
 * A Turso database URL as the client connects to it, and the write mode it
 * asks for. Batches run BEGIN IMMEDIATE unless the URL says
 * `?write_mode=concurrent`, which only a TursoDB (`turso://`) target can run:
 * every buyer-visible write raises the one `cache_clock` row, so two
 * concurrent batches always conflict and retry until a target's own load
 * proof shows otherwise. The parameter is removed from the URL the client
 * connects to; any other query, a fragment or credentials are refused.
 */
export function parseTursoDatabaseUrl(url: string): { url: string; writeBatchMode: "immediate" | "concurrent" } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(
      "Turso database configuration is invalid: TURSO_DATABASE_URL must be a valid URL.",
    );
  }

  if (
    !["https:", "libsql:", "turso:"].includes(parsed.protocol) ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.hash
  ) {
    throw new Error(
      "Turso database configuration is invalid: TURSO_DATABASE_URL must be a credential-free Turso HTTPS URL.",
    );
  }

  const parameters = [...parsed.searchParams.keys()];
  const writeMode = parsed.searchParams.get(TURSO_WRITE_MODE_PARAMETER);
  if (
    parameters.some((name) => name !== TURSO_WRITE_MODE_PARAMETER) ||
    parsed.searchParams.getAll(TURSO_WRITE_MODE_PARAMETER).length > 1 ||
    (writeMode !== null && writeMode !== "concurrent" && writeMode !== "immediate")
  ) {
    throw new Error(
      "Turso database configuration is invalid: TURSO_DATABASE_URL accepts only the query write_mode=immediate or write_mode=concurrent.",
    );
  }
  if (writeMode === "concurrent" && parsed.protocol !== "turso:") {
    throw new Error(
      "Turso database configuration is invalid: write_mode=concurrent needs a TursoDB (turso://) URL.",
    );
  }

  return {
    url: url.split("?")[0]!,
    writeBatchMode: writeMode === "concurrent" ? "concurrent" : "immediate",
  };
}

function requireTursoConfiguration(
  urlValue: unknown,
  tokenValue: unknown,
): Extract<DatabaseConfiguration, { provider: "turso" }> {
  const url = optionalString(urlValue);
  const authToken = optionalString(tokenValue);

  if (!url) {
    throw new Error(
      "Turso database configuration is incomplete: TURSO_DATABASE_URL is required.",
    );
  }
  if (!authToken) {
    throw new Error(
      "Turso database configuration is incomplete: TURSO_AUTH_TOKEN is required.",
    );
  }

  return { provider: "turso", ...parseTursoDatabaseUrl(url), authToken };
}

function requirePostgresConfiguration(
  { POSTGRES_CONNECTION: given, POSTGRES_DATABASE_URL: connectionStringValue, HYPERDRIVE: hyperdriveValue }: DatabaseEnvironment,
): Extract<DatabaseConfiguration, { provider: "postgres" }> {
  if (given) return { provider: "postgres", transport: "given", connection: given };
  const hyperdrive = hyperdriveValue && typeof hyperdriveValue === "object"
    ? optionalString(Reflect.get(hyperdriveValue, "connectionString"))
    : undefined;
  const connectionString = hyperdrive ?? optionalString(connectionStringValue);
  if (!connectionString) {
    throw new Error(
      "PostgreSQL database configuration is incomplete: POSTGRES_DATABASE_URL, HYPERDRIVE or POSTGRES_CONNECTION is required.",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new Error(
      "PostgreSQL database configuration is invalid: POSTGRES_DATABASE_URL must be a valid PostgreSQL connection string.",
    );
  }
  if (
    (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:")
    || !parsed.hostname
    || !parsed.pathname
    || parsed.pathname === "/"
  ) {
    throw new Error(
      "PostgreSQL database configuration is invalid: POSTGRES_DATABASE_URL must use postgres:// or postgresql:// and name a database.",
    );
  }
  return {
    provider: "postgres",
    connectionString,
    transport: hyperdrive || !parsed.hostname.toLowerCase().endsWith(".neon.tech")
      ? "native"
      : "neon-http",
  };
}

/**
 * Resolve exactly one database provider from immutable deployment bindings.
 *
 * D1 is the zero-configuration default. Complete Turso or PostgreSQL
 * credentials select that external provider when the configuration is
 * unambiguous. DATABASE_PROVIDER remains an explicit cutover/rollback pin.
 */
export function resolveDatabaseConfiguration(
  env: DatabaseEnvironment = {},
): DatabaseConfiguration {
  const explicitProvider = optionalString(env.DATABASE_PROVIDER)?.toLowerCase();

  if (
    explicitProvider
    && explicitProvider !== "d1"
    && explicitProvider !== "turso"
    && explicitProvider !== "postgres"
  ) {
    throw new Error(
      `Unsupported DATABASE_PROVIDER ${JSON.stringify(explicitProvider)}. Expected "d1", "turso", or "postgres".`,
    );
  }

  if (explicitProvider === "turso") {
    return requireTursoConfiguration(
      env.TURSO_DATABASE_URL,
      env.TURSO_AUTH_TOKEN,
    );
  }

  if (explicitProvider === "postgres") {
    return requirePostgresConfiguration(env);
  }

  const hasTursoConfiguration = Boolean(env.TURSO_DATABASE_URL || env.TURSO_AUTH_TOKEN);
  const hasPostgresConfiguration = Boolean(
    env.POSTGRES_CONNECTION || env.POSTGRES_DATABASE_URL || env.HYPERDRIVE,
  );
  if (
    explicitProvider !== "d1"
    && hasTursoConfiguration
    && hasPostgresConfiguration
  ) {
    throw new Error(
      "Database configuration is ambiguous: Turso and PostgreSQL credentials are both installed. Set DATABASE_PROVIDER explicitly.",
    );
  }

  if (explicitProvider !== "d1" && hasPostgresConfiguration) {
    return requirePostgresConfiguration(env);
  }

  if (explicitProvider !== "d1" && hasTursoConfiguration) {
    return requireTursoConfiguration(
      env.TURSO_DATABASE_URL,
      env.TURSO_AUTH_TOKEN,
    );
  }

  if (!env.DB) {
    throw new Error(
      "D1 database binding (env.DB) is not available. Configure DB or install one complete external database configuration.",
    );
  }

  return { provider: "d1", binding: env.DB };
}
