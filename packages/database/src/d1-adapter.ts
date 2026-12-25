import { drizzleD1 } from "./drizzle-clients";
import { refuseNulValues, sqliteDatabaseError } from "./errors";
import { registerDatabaseProvider } from "./provider";
import { countDatabaseCall, observeD1Prepare, observeD1Statement, WRITE_STATEMENT } from "./read-observer";
import type { Database } from "./types";

type D1SessionFactory = (
  constraintOrBookmark?: string,
) => Pick<D1Database, "prepare" | "batch">;

const STATEMENT_METHODS = new Set<PropertyKey>(["all", "run", "raw", "first"]);

/** The binding's own statement behind each statement this adapter handed out (D1's batch takes only its own). */
const originalStatements = new WeakMap<object, { statement: D1PreparedStatement; writes: boolean }>();

function mapped<T>(writes: boolean, work: () => Promise<T>): Promise<T> {
  return countDatabaseCall(writes, async () => {
    try {
      return await work();
    } catch (error) {
      throw sqliteDatabaseError(error, "d1");
    }
  });
}

function mappedStatement(statement: D1PreparedStatement, writes: boolean): D1PreparedStatement {
  const proxy = new Proxy(statement, {
    get(target, property) {
      if (property === "bind") {
        return (...values: unknown[]) => {
          refuseNulValues(values, "d1");
          return mappedStatement(target.bind(...values), writes);
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== "function") return value;
      const method = value as (...args: unknown[]) => Promise<unknown>;
      return STATEMENT_METHODS.has(property)
        ? (...args: unknown[]) => mapped(writes, () => method.apply(target, args))
        : method.bind(target);
    },
  });
  originalStatements.set(proxy, { statement, writes });
  return proxy;
}

/**
 * A D1 binding whose statements and batches fail only with `DatabaseError`
 * (errors.ts), mapped from D1's own messages: the one place D1's error text
 * is read.
 */
export function withD1Errors(binding: D1Database): D1Database {
  return new Proxy(binding, {
    get(target, property) {
      if (property === "prepare") return (query: string) => mappedStatement(target.prepare(query), WRITE_STATEMENT.test(query));
      if (property === "batch") {
        return (statements: D1PreparedStatement[]) => {
          const originals = statements.map((statement) => originalStatements.get(statement));
          return mapped(originals.some((original) => original?.writes ?? true), () =>
            target.batch(statements.map((statement, index) => originals[index]?.statement ?? statement)));
        };
      }
      if (property === "withSession") {
        const withSession = Reflect.get(target, property, target) as unknown;
        if (typeof withSession !== "function") return withSession;
        return (constraintOrBookmark?: string) =>
          withD1Errors((withSession as D1SessionFactory).call(target, constraintOrBookmark) as D1Database);
      }
      // The binding's own methods run on the binding itself (workerd's classes check their receiver).
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

function createD1RequestClient(binding: D1Database): D1Database {
  const candidate = Reflect.get(binding, "withSession") as unknown;
  // Every statement, batches included, is prepared through `prepare`, which
  // reports it to the request's read observer (read-observer.ts).
  if (typeof candidate !== "function") return observeD1Prepare(binding);
  const withSession = candidate as D1SessionFactory;

  // The first operation observes the primary. Later reads in the same request
  // may use a replica without losing sequential consistency.
  const session = withSession.call(binding, "first-primary");
  const prepare = (query: string) => observeD1Statement(query, (sql) => session.prepare(sql));
  const batch = session.batch.bind(session);
  return new Proxy(binding, {
    get(target, property, receiver) {
      if (property === "prepare") return prepare;
      if (property === "batch") return batch;
      return Reflect.get(target, property, receiver);
    },
  });
}

/** The application's Database over a D1 binding, for one request or Worker event. */
export function createD1Database(binding: D1Database): Database {
  // A client per call, so no binding or provider outlives its request; only
  // the code-derived relational schema is shared (drizzle-clients.ts).
  return registerDatabaseProvider(drizzleD1(createD1RequestClient(withD1Errors(binding))), "d1") as unknown as Database;
}
