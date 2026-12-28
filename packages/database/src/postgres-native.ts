import { Client as PgClient } from "pg";
import type { PostgresConnection, PostgresFullResult, PostgresStatement, PostgresTransaction } from "./postgres-connection";

interface NativePostgresResult {
  rows: unknown[][];
  fields: Array<{ name: string; dataTypeID: number }>;
}

interface NativePostgresClient {
  connect(): Promise<void>;
  query(config: {
    text: string;
    values?: unknown[];
    name?: string | undefined;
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

const LEVEL = { ReadCommitted: "READ COMMITTED", RepeatableRead: "REPEATABLE READ" } as const;

function postgresBeginSql({ isolation, readOnly }: PostgresTransaction): string {
  return `BEGIN ISOLATION LEVEL ${LEVEL[isolation]} ${readOnly ? "READ ONLY" : "READ WRITE"}`;
}

/**
 * Native PostgreSQL transport for a normal connection string or a Cloudflare
 * Hyperdrive connection string. Each transaction owns and closes its client;
 * Hyperdrive supplies the regional pool in production, and with it the plans
 * kept by name.
 */
export function connectNativePostgres(
  connectionString: string,
  options: NativePostgresConnectionOptions = {},
): PostgresConnection {
  const createClient = options.createClient ?? ((url: string) =>
    new PgClient({ connectionString: url, pipeline: true }) as unknown as NativePostgresClient);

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

  const send = async (client: NativePostgresClient, { text, values, name }: PostgresStatement): Promise<PostgresFullResult> =>
    toPostgresFullResult(await client.query({ text, values: [...values], name, rowMode: "array" }));

  return {
    run: (statements, how) => withClient(async (client) => {
      const begun = client.query({ text: postgresBeginSql(how), rowMode: "array" });
      // A write's is answered before anything else is sent: after a refused BEGIN each statement would be saved alone.
      if (!how.readOnly) await begun;
      // Sent together, in order, in one trip, COMMIT with them: no row stays locked while an answer
      // travels. After a failure the server refuses the rest, so the first refusal is the cause,
      // and its COMMIT is a ROLLBACK.
      const settled = await Promise.allSettled([
        begun,
        ...statements.map((statement) => send(client, statement)),
        client.query({ text: "COMMIT", rowMode: "array" }),
      ]);
      const results = settled.map((result) => {
        if (result.status === "rejected") throw result.reason;
        return result.value;
      });
      return results.slice(1, -1) as PostgresFullResult[];
    }),
  };
}
