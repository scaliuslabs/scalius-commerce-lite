/**
 * How the store reaches PostgreSQL. It has two ways of its own (postgres-native.ts, postgres-neon.ts); a host that
 * keeps a pool or another driver hands the API Worker one more as `env.POSTGRES_CONNECTION`, which wins over every
 * address. Whoever writes one keeps this:
 *
 * - One `run` is one transaction: its statements in order at that level, READ ONLY when it says so, and all of them
 *   saved or none. The store keeps nothing in a session between two runs, so any connection will do for the next.
 * - It answers one result a statement, in order, with positional rows and the values as `pg` parses them (a `bigint`
 *   comes as text).
 * - A failure rejects with the driver's own error, whose `code` is the SQLSTATE: of the statement that failed, not of
 *   those the server refused for its sake. It never tries again: the store knows which writes may run twice.
 */
export interface PostgresConnection {
  run(statements: readonly PostgresStatement[], how: PostgresTransaction): Promise<PostgresFullResult[]>;
}

export interface PostgresStatement {
  text: string;
  values: readonly unknown[];
  /**
   * The store sends this text again and again (postgres-statement-names.ts): prepared under this name, PostgreSQL
   * plans it once a connection. A way that keeps no connection leaves the name out.
   */
  name?: string | undefined;
}

export interface PostgresTransaction {
  isolation: "ReadCommitted" | "RepeatableRead";
  readOnly: boolean;
}

export interface PostgresResultField {
  name?: string;
  dataTypeID: number;
}

export interface PostgresFullResult {
  rows: unknown[][];
  fields: PostgresResultField[];
}
