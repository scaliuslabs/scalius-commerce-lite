import { Client as PgClient } from "pg";
import type { PostgresFullResult, PostgresHttpConnection } from "./postgres-callbacks";

interface NativePostgresResult {
  rows: unknown[][];
  fields: Array<{ name: string; dataTypeID: number }>;
}

interface NativePostgresClient {
  connect(): Promise<void>;
  query(config: {
    text: string;
    values?: unknown[];
    rowMode: "array";
  }): Promise<NativePostgresResult | NativePostgresResult[]>;
  end(): Promise<void>;
}

export interface NativePostgresConnectionOptions {
  createClient?: (connectionString: string) => NativePostgresClient;
}

function toPostgresFullResult(result: NativePostgresResult | NativePostgresResult[]): PostgresFullResult {
  if (Array.isArray(result)) {
    // A generated migration breakpoint may contain a function and its trigger.
    // pg returns one result per command; the transport keeps one per breakpoint.
    if (result.some((command) => command.fields.length > 0 || command.rows.length > 0)) {
      throw new Error("Multi-command PostgreSQL queries cannot return rows.");
    }
    return { rows: [], fields: [] };
  }
  return {
    rows: result.rows,
    fields: result.fields.map((field) => ({
      name: field.name,
      dataTypeID: field.dataTypeID,
    })),
  };
}

function postgresBeginSql(
  isolationLevel: "ReadCommitted" | "RepeatableRead" | "Serializable",
  readOnly: boolean,
): string {
  const isolation = isolationLevel === "ReadCommitted"
    ? "READ COMMITTED"
    : isolationLevel === "RepeatableRead"
      ? "REPEATABLE READ"
      : "SERIALIZABLE";
  return `BEGIN ISOLATION LEVEL ${isolation} ${readOnly ? "READ ONLY" : "READ WRITE"}`;
}

/**
 * Native PostgreSQL transport for a normal connection string or a Cloudflare
 * Hyperdrive connection string. Each operation owns and closes its client;
 * Hyperdrive supplies the regional pool in production.
 */
export function connectNativePostgres(
  connectionString: string,
  options: NativePostgresConnectionOptions = {},
): PostgresHttpConnection {
  const createClient = options.createClient ?? ((url: string) =>
    new PgClient({ connectionString: url, pipeline: true }) as unknown as NativePostgresClient);
  const descriptors = new WeakMap<object, { sql: string; params: readonly unknown[] }>();

  const withClient = async <T>(
    operation: (client: NativePostgresClient) => Promise<T>,
  ): Promise<T> => {
    const client = createClient(connectionString);
    let connected = false;
    let outcome: { ok: true; value: T } | { ok: false; error: unknown };
    try {
      await client.connect();
      connected = true;
      outcome = { ok: true, value: await operation(client) };
    } catch (error) {
      outcome = { ok: false, error };
    }

    if (connected) {
      try {
        await client.end();
      } catch (error) {
        // A close failure matters only when it is the primary failure. Query
        // and transaction errors retain their PostgreSQL codes for retries.
        if (outcome.ok) throw error;
      }
    }

    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  };

  const execute = async (
    client: NativePostgresClient,
    descriptor: { sql: string; params: readonly unknown[] },
  ): Promise<PostgresFullResult> => toPostgresFullResult(await client.query({
    text: descriptor.sql,
    values: [...descriptor.params],
    rowMode: "array",
  }));

  return {
    query(sql, params) {
      const descriptor = { sql, params };
      let standalone: Promise<PostgresFullResult> | undefined;
      const query = {
        then<TResult1 = PostgresFullResult, TResult2 = never>(
          onfulfilled?: ((value: PostgresFullResult) => TResult1 | PromiseLike<TResult1>) | null,
          onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
        ): PromiseLike<TResult1 | TResult2> {
          standalone ??= withClient((client) => execute(client, descriptor));
          return standalone.then(onfulfilled, onrejected);
        },
      } satisfies PromiseLike<PostgresFullResult>;
      descriptors.set(query, descriptor);
      return query;
    },
    async transaction(queries, transactionOptions) {
      const statements = queries.map((query) => {
        const descriptor = descriptors.get(query as object);
        if (!descriptor) {
          throw new Error("Native PostgreSQL transaction received a foreign query object.");
        }
        return descriptor;
      });
      return await withClient(async (client) => {
        await client.query({
          text: postgresBeginSql(
            transactionOptions.isolationLevel,
            transactionOptions.readOnly,
          ),
          rowMode: "array",
        });
        try {
          // Sent together, in order, in one trip. After a failure the server refuses the rest, so
          // the first refusal is the cause; COMMIT goes only once every statement has answered.
          const settled = await Promise.allSettled(statements.map((statement) => execute(client, statement)));
          const results = settled.map((result) => {
            if (result.status === "rejected") throw result.reason;
            return result.value;
          });
          await client.query({ text: "COMMIT", rowMode: "array" });
          return results;
        } catch (error) {
          try {
            await client.query({ text: "ROLLBACK", rowMode: "array" });
          } catch {
            // Preserve the query failure; closing the client discards the session.
          }
          throw error;
        }
      });
    },
  };
}
