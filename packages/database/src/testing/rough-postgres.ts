/**
 * Test-only: the application's database over one PostgreSQL store, on sessions as bad as they get: they pause anywhere,
 * are cut after any statement, and lose the answer of a write that was saved. For the storms, in which everybody writes at
 * once and the books must agree afterwards. The production adapter otherwise: its levels, its lock timeout, its reruns.
 *
 * Never import this from Worker code.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { Pool, type PoolClient } from "pg";

import { createPostgresDatabase, type PostgresConnection } from "../postgres-adapter";
import type { Database } from "../types";

/** A storm's size: short with every change, long at the release tier. `STORM_SEEDS` and `STORM_OPS` ask for another. */
export function stormSize(ops: number): { seeds: number[]; ops: number; at: number } {
  const release = process.env.SCALIUS_TEST_TIER === "release";
  return {
    seeds: (process.env.STORM_SEEDS ?? (release ? "1,2,3,4,5,6" : "1")).split(",").map(Number),
    ops: Number(process.env.STORM_OPS ?? (release ? ops * 3 : ops)),
    at: 16,
  };
}

/** The same numbers for the same seed. */
export function seeded(seed: number): () => number {
  let state = seed * 2654435761 >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/** Which command a statement belongs to, for what a circle of waits is told as. */
const command = new AsyncLocalStorage<string>();
export const during = <T>(name: string, work: () => Promise<T>): Promise<T> => command.run(name, work);

const CUT = "the connection was cut";
const LOST = "the answer was lost";
/** Whether the session failed whoever wrote, not the store: ask again. */
export function sessionBroke(error: unknown): boolean {
  for (let at = error; at; at = (at as { cause?: unknown }).cause) if ([CUT, LOST].some((text) => String((at as Error).message).includes(text))) return true;
  return false;
}

export interface RoughPostgres {
  db: Database;
  exec(sql: string, values?: unknown[]): Promise<Array<Record<string, unknown>>>;
  /** What happened, for the test's own words: sessions cut, answers lost, writes run again and who waited for whom in a circle. */
  told(): string;
  close(): Promise<void>;
}

/** `trouble`: how often after a statement a session pauses or is cut, and how often a saved write's answer is lost. */
export function roughPostgres(url: string, next: () => number, trouble: { cut: number; lose: number; pause: number } = { cut: 0, lose: 0, pause: 0 }): RoughPostgres {
  const pool = new Pool({ connectionString: url, max: 40 });
  pool.on("error", () => undefined);
  const count = { cut: 0, lost: 0, reruns: new Map<string, number>(), circles: new Map<string, number>() };
  const more = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1);
  const doing = new Map<number, string>();
  const run = async (session: PoolClient, text: string, values: readonly unknown[]) => {
    const result = await session.query({ text, values: [...values], rowMode: "array" });
    return { rows: result.rows as unknown[][], fields: result.fields.map((field) => ({ name: field.name, dataTypeID: field.dataTypeID })) };
  };
  const connection: PostgresConnection = {
    async run(statements, { isolation, readOnly }) {
      const session = await pool.connect();
      const pid = (session as unknown as { processID: number }).processID;
      try {
        await session.query(`BEGIN ISOLATION LEVEL ${isolation === "ReadCommitted" ? "READ COMMITTED" : "REPEATABLE READ"}${readOnly ? " READ ONLY" : ""}`);
        const results = [];
        for (const { text, values } of statements) {
          if (!readOnly) doing.set(pid, `${command.getStore() ?? "?"} at ${/^\s*(?:insert into|update|delete from)\s+"?(\w+)"?/i.exec(text)?.[1] ?? "a question"}`);
          try { results.push(await run(session, text, values)); } catch (error) {
            const { code, detail } = error as { code?: string; detail?: string };
            if (code === "40P01") more(count.circles, [...new Set([...(detail ?? "").matchAll(/Process (\d+) waits/g)].map(([, waiting]) => doing.get(Number(waiting)) ?? "?"))].sort().join(" <> "));
            throw error;
          }
          if (readOnly) continue;
          if (next() < trouble.pause) await new Promise((resolve) => setTimeout(resolve, next() * 8));
          if (next() < trouble.cut) { count.cut += 1; throw new Error(CUT); }
        }
        await session.query("COMMIT");
        if (!readOnly && next() < trouble.lose) { count.lost += 1; throw Object.assign(new Error(LOST), { saved: true }); }
        return results;
      } catch (error) {
        if (!(error as { saved?: boolean }).saved) await session.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        session.release();
      }
    },
  };
  return {
    db: createPostgresDatabase(connection, { onSerializationRetry: ({ code }) => { more(count.reruns, code); } }),
    exec: async (sql, values) => (await pool.query(sql, values)).rows as Array<Record<string, unknown>>,
    told: () => `${count.cut} cut, ${count.lost} answers lost, run again ${JSON.stringify([...count.reruns])}, circles ${JSON.stringify([...count.circles])}`,
    close: () => pool.end(),
  };
}
