// Test-only: a database that fails at a chosen call. `createFaults` counts the
// application's calls (a statement on its own, or a batch) and fails the
// armed one: before it runs, or once it committed with its answer lost.
import type { PostgresHttpConnection } from "../postgres-adapter";

/** One failure armed at a time, counted in database calls. */
export function createFaults() {
  let left = -1;
  let down = false;
  let answerLost = false;
  const faults = {
    /** Failures since the last `calm`. */
    hits: 0,
    /** Fail the call after the next `after` calls: before it runs or once it committed; `down` fails every later one too. */
    arm(input: { after: number; answerLost: boolean; down: boolean }) {
      left = input.after;
      ({ down, answerLost } = input);
    },
    calm() {
      left = -1;
      faults.hits = 0;
    },
    async run<T>(call: () => Promise<T>): Promise<T> {
      if (left < 0) return call();
      if (left > 0) {
        left -= 1;
        return call();
      }
      if (!down) left = -1;
      faults.hits += 1;
      if (answerLost) await call();
      throw new Error("D1_ERROR: Network connection lost.");
    },
  };
  return faults;
}
export type Faults = ReturnType<typeof createFaults>;

/** A D1 binding whose calls (a statement on its own, or a batch) go through `faults`. */
export function faultyD1(binding: D1Database, faults: Faults): D1Database {
  const plain = new WeakMap<object, D1PreparedStatement>();
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const wrapped = new Proxy(statement, {
      get(target, name) {
        const value = Reflect.get(target, name, target) as unknown;
        if (typeof value !== "function") return value;
        const method = value.bind(target) as (...values: unknown[]) => unknown;
        if (name === "bind") return (...values: unknown[]) => wrap(method(...values) as D1PreparedStatement);
        if (name === "all" || name === "raw" || name === "run" || name === "first") return (...values: unknown[]) => faults.run(async () => method(...values));
        return method;
      },
    });
    plain.set(wrapped, statement);
    return wrapped;
  };
  return {
    prepare: (query: string) => wrap(binding.prepare(query)),
    batch: (statements: D1PreparedStatement[]) => faults.run(() => binding.batch(statements.map((statement) => plain.get(statement) ?? statement))),
    exec: (query: string) => binding.exec(query),
  } as unknown as D1Database;
}

/** The same for the PostgreSQL adapter's connection: a read on its own, or a transaction. */
export function faultyPostgres(connection: PostgresHttpConnection, faults: Faults): PostgresHttpConnection {
  const plain = new WeakMap<object, ReturnType<PostgresHttpConnection["query"]>>();
  const wrap = (query: ReturnType<PostgresHttpConnection["query"]>) => {
    const wrapped = new Proxy(query, {
      get(target, name) {
        const value = Reflect.get(target, name, target) as unknown;
        if (typeof value !== "function") return value;
        const method = value.bind(target) as (...values: unknown[]) => unknown;
        if (name !== "then") return method;
        return (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) => faults.run(async () => await target).then(resolve, reject);
      },
    });
    plain.set(wrapped, query);
    return wrapped;
  };
  return {
    query: (text, params) => wrap(connection.query(text, params)),
    transaction: (queries, options) => faults.run(() => connection.transaction(queries.map((query) => plain.get(query) ?? query), options)),
  };
}
