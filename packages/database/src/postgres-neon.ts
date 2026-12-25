import { neon } from "@neondatabase/serverless";
import type { PostgresFullResult, PostgresHttpConnection, PostgresQuery } from "./postgres-callbacks";

/** Neon's one-shot HTTP transport. */
export function connectNeonPostgres(
  connectionString: string,
): PostgresHttpConnection {
  const sql = neon(connectionString, { arrayMode: true, fullResults: true });
  return {
    query(query, params) {
      return sql.query(query, [...params]) as unknown as PostgresQuery;
    },
    async transaction(queries, options) {
      return await sql.transaction(
        queries as never[],
        options,
      ) as unknown as PostgresFullResult[];
    },
  };
}
