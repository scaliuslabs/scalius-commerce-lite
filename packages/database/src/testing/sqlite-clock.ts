import type { DatabaseSync } from "node:sqlite";

import { shadowClock } from "./shadow";
import { readSqliteTimeFrom } from "./sqlite-time";

/**
 * One connection-local clock for SQL predicates, timestamp defaults and event
 * ids (`readSqliteTimeFrom`). Its evaluator closes with the owning database,
 * including fixtures and temporary DVC copies.
 */
export function createSqliteClock(sqlite: DatabaseSync, milliseconds: number | (() => number)) {
  let read = typeof milliseconds === "function" ? milliseconds : () => milliseconds;
  const valid = (value: number) => {
    if (!Number.isFinite(value) || !Number.isFinite(new Date(value).getTime())) throw new Error("Invalid SQLite test time");
    return value;
  };
  valid(read());
  const set = (value: number) => {
    valid(value);
    read = () => value;
  };
  const release = readSqliteTimeFrom(sqlite, () => valid(read()));
  const close = sqlite.close.bind(sqlite);
  sqlite.close = () => {
    try { close(); }
    finally { release(); }
  };
  shadowClock(sqlite, () => valid(read()));
  return {
    get milliseconds() { return valid(read()); },
    get seconds() { return Math.floor(valid(read()) / 1_000); },
    set,
    advance(milliseconds: number) { set(valid(read()) + milliseconds); },
  };
}

export type SqliteClock = ReturnType<typeof createSqliteClock>;
