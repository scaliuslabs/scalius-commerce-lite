/**
 * Test-only: the application's database over one PostgreSQL store, its write batches sent one statement at a time, so a
 * test can let somebody else commit between any two of them. The production adapter otherwise: its levels, its lock
 * timeout, its reruns.
 *
 * `way` is one not to do it, for a test that shows what the levels and the holds are for. None holds a row it only asks
 * about; every write waits (`naive`), or is SERIALIZABLE, as each was until migration 0302.
 *
 * Never import this from Worker code.
 */
import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";

import { createPostgresDatabase, type PostgresHttpConnection } from "../postgres-adapter";
import { writtenTable } from "../read-observer";
import type { Database } from "../types";
import type { NativePostgres } from "./postgres-native";

/** A write that changes nothing (`holdRows`), as PostgreSQL is sent it. */
const HOLD = /^\s*update "(\w+)" set "(\w+)" = "\1"\."\2" where /i;
const NAMED_HOLD = /^\s*insert into "checkout_fences"[\s\S]*'hold:|^\s*insert into "checkout_fences"[\s\S]*set "revision" = "checkout_fences"\."revision"\s*$/i;
const BEGIN = { RepeatableRead: "REPEATABLE READ", ReadCommitted: "READ COMMITTED", Serializable: "SERIALIZABLE" } as const;

export interface Step {
  statement: string;
  /** Which statement of its batch, from 0; the lock timeout does not count. */
  at: number;
  of: number;
}

export interface SteppedPostgres {
  db: Database;
  /** What runs after each statement of a write from now on. */
  step(after: ((step: Step) => Promise<void> | void) | null): void;
  /** How often a write ran again. */
  reruns(): number;
  /** Lets `work`, sent through this database, run until it is done or waits for a row somebody else holds. */
  untilDoneOrWaiting(work: Promise<unknown>): Promise<"done" | "waiting">;
  /** SQL as it is, in a session of its own. */
  exec(sql: string, values?: unknown[]): Promise<Array<Record<string, unknown>>>;
  close(): Promise<void>;
}

export function steppedPostgres(store: Pick<NativePostgres, "url">, options: { way?: "naive" | "serializable" } = {}): SteppedPostgres {
  const name = `stepped_${randomUUID()}`;
  const pool = new Pool({ connectionString: store.url, max: 10, application_name: name });
  pool.on("error", () => undefined);
  let reruns = 0;
  let after: Parameters<SteppedPostgres["step"]>[0] = null;
  const asked = new WeakMap<object, { sql: string; params: readonly unknown[] }>();
  const run = async (session: PoolClient, sql: string, params: readonly unknown[]) => {
    const result = await session.query({ text: sql, values: [...params], rowMode: "array" });
    return { rows: result.rows as unknown[], fields: result.fields.map((field) => ({ name: field.name, dataTypeID: field.dataTypeID })) };
  };
  const inSession = async <T>(work: (session: PoolClient) => Promise<T>): Promise<T> => {
    const session = await pool.connect();
    try { return await work(session); } finally { session.release(); }
  };
  const connection = {
    query(sql: string, params: readonly unknown[]) {
      let result: Promise<unknown> | undefined;
      // A write alone commits by itself; here it is stopped before that, as any other.
      const alone = () => writtenTable(sql) === null ? inSession((session) => run(session, sql, params))
        : connection.transaction([connection.query(sql, params)], { arrayMode: true, fullResults: true, isolationLevel: "ReadCommitted", readOnly: false }).then(([only]) => only);
      const query = { then: (done: never, failed: never) => (result ??= alone()).then(done, failed) };
      asked.set(query, { sql, params });
      return query;
    },
    transaction: (queries: object[], { isolationLevel, readOnly }: { isolationLevel: keyof typeof BEGIN; readOnly: boolean }) => inSession(async (session) => {
      const statements = queries.map((query) => asked.get(query)!);
      await session.query(`BEGIN ISOLATION LEVEL ${!options.way || readOnly ? BEGIN[isolationLevel] : options.way === "naive" ? "READ COMMITTED" : "SERIALIZABLE"}${readOnly ? " READ ONLY" : ""}`);
      try {
        const results = [];
        let at = 0;
        const of = statements.filter(({ sql }) => !sql.startsWith("SET LOCAL")).length;
        for (const { sql, params } of statements) {
          if (options.way && (HOLD.test(sql) || NAMED_HOLD.test(sql))) {
            results.push({ rows: [], fields: [] });
            at += 1;
            continue;
          }
          results.push(await run(session, sql, params));
          if (readOnly || sql.startsWith("SET LOCAL")) continue;
          await after?.({ statement: sql, at, of });
          at += 1;
        }
        await session.query("COMMIT");
        return results;
      } catch (error) {
        await session.query("ROLLBACK");
        throw error;
      }
    }),
  } as unknown as PostgresHttpConnection;
  const db = createPostgresDatabase(store.url, { connect: () => connection, onSerializationRetry: () => { reruns += 1; } });
  const exec: SteppedPostgres["exec"] = async (sql, values) => (await pool.query(sql, values)).rows as Array<Record<string, unknown>>;
  return {
    db, exec, step: (next) => { after = next; }, reruns: () => reruns, close: () => pool.end(),
    async untilDoneOrWaiting(work) {
      let done = false;
      void work.then(() => { done = true; }, () => { done = true; });
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 1));
        if (done) return "done";
        const waiting = await exec("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND application_name = $1 AND state = 'active' AND wait_event_type = 'Lock' LIMIT 1", [name]);
        if (waiting.length > 0) return "waiting";
      }
    },
  };
}
