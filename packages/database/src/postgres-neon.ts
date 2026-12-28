import { neon } from "@neondatabase/serverless";
import type { PostgresConnection, PostgresFullResult } from "./postgres-connection";

/** Neon's one-shot HTTP transport. It keeps no connection, so no names. */
export function connectNeonPostgres(connectionString: string): PostgresConnection {
  const sql = neon(connectionString, { arrayMode: true, fullResults: true });
  return {
    async run(statements, { isolation, readOnly }) {
      const queries = statements.map(({ text, values }) => sql.query(text, [...values]));
      // A read alone needs no transaction around it.
      if (readOnly && queries.length === 1) return [await queries[0]] as unknown as PostgresFullResult[];
      return await sql.transaction(queries, { arrayMode: true, fullResults: true, isolationLevel: isolation, readOnly }) as unknown as PostgresFullResult[];
    },
  };
}
