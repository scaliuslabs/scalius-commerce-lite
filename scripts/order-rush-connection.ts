/**
 * The connections of order-rush.mjs's buyers. The bundle puts this in place of packages/database/src/postgres-native.ts,
 * the transport of a store that runs beside its database, so that the way to the database does not cap the rate:
 *
 * - a transaction (BEGIN, its statements, COMMIT) goes out whole, in one trip. The store's transactions are complete
 *   before they start, and PostgreSQL turns the COMMIT of a failed one into a rollback;
 * - connections stay open, and the next buyer's transaction follows the last one without waiting for its answer. How
 *   many transactions the database works on at once is the number of connections.
 *
 * `--trips store` keeps the store's own transport on the same open connections: each transaction then has one to
 * itself for as many trips as the store takes.
 */
import { createHash } from "node:crypto";
import { Client, type Client as PgClient } from "pg";
import type { PostgresFullResult, PostgresHttpConnection } from "../packages/database/src/postgres-callbacks";
import { connectNativePostgres as storeTransport } from "../packages/database/src/postgres-native";

export type Trips = "one" | "store";
export type Plans = "new" | "kept";

interface Statement {
  text: string;
  values: unknown[];
}

interface Session {
  client: PgClient;
  /** Transactions sent and not answered yet. */
  waiting: number;
}

/** What this process asked of the databases: calls (a transaction or a read alone), and the statements in them. */
export const asked = { calls: 0, statements: 0 };
/** What they refused, by SQLSTATE and constraint. The store runs many of these again: a buyer may never hear of one. */
export const refused: Record<string, number> = {};

const sessions: Session[] = [];
/** Transactions waiting for a connection of their own (`--trips store`). */
const queue: Array<(session: Session) => void> = [];
let connection: PostgresHttpConnection;

async function openSession(url: string): Promise<Session> {
  const client = new Client({ connectionString: url, pipeline: true, keepAlive: true, application_name: "order-rush" });
  const session = { client, waiting: 0 };
  // A connection the server closed: its transactions fail, the next ones take another, and a new one replaces it.
  client.on("error", () => {
    if (!sessions.includes(session)) return;
    sessions.splice(sessions.indexOf(session), 1);
    openSession(url).then((next) => sessions.push(next), () => undefined);
  });
  await client.connect();
  return session;
}

/**
 * A statement's name on its connection (`--plans kept`): PostgreSQL then plans it once a connection, not once an
 * order. Null when it plans each statement anew, as a transport without lasting connections makes it do.
 */
let nameOf: ((text: string) => string) | null = null;
function keptNames(): (text: string) => string {
  const names = new Map<string, string>();
  return (text) => {
    let name = names.get(text);
    if (!name) names.set(text, name = `s${createHash("sha1").update(text).digest("hex")}`);
    return name;
  };
}

/** Opens the connections before the first buyer, so no order pays for one. */
export async function openConnections(url: string, count: number, trips: Trips, plans: Plans = "new"): Promise<void> {
  nameOf = plans === "kept" ? keptNames() : null;
  sessions.push(...await Promise.all(Array.from({ length: count }, () => openSession(url))));
  connection = trips === "one" ? inOneTrip() : inStoreTrips(url);
}

export async function closeConnections(): Promise<void> {
  await Promise.all(sessions.splice(0).map(({ client }) => client.end()));
}

/** The connection with the least to do. */
function leastBusy(): Session {
  let best = sessions[0];
  if (!best) throw Object.assign(new Error("The database closed every connection."), { code: "08006" });
  for (const session of sessions) if (session.waiting < best.waiting) best = session;
  return best;
}

/** Counts a refusal once: what follows it in the transaction is refused for its sake (25P02). */
function counted(error: unknown): unknown {
  const { code = "none", constraint } = error as { code?: string; constraint?: string };
  if (code !== "25P02") {
    const name = constraint ? `${code} ${constraint}` : code;
    refused[name] = (refused[name] ?? 0) + 1;
  }
  return error;
}

/** Sends the statements together and answers with their results, or with the first refusal: the cause of the rest. */
async function send(statements: readonly Statement[]): Promise<PostgresFullResult[]> {
  const session = leastBusy();
  session.waiting += 1;
  asked.calls += 1;
  asked.statements += statements.length;
  // One write to the socket, not one a statement.
  const { stream } = (session.client as unknown as { connection: { stream: { cork(): void; uncork(): void } } }).connection;
  stream.cork();
  const sent = statements.map((statement) => session.client.query({
    ...statement, ...(nameOf && statement.values.length > 0 ? { name: nameOf(statement.text) } : {}), rowMode: "array",
  }));
  stream.uncork();
  const settled = await Promise.allSettled(sent);
  session.waiting -= 1;
  return settled.map((result) => {
    if (result.status === "rejected") throw counted(result.reason);
    return { rows: result.value.rows as unknown[][], fields: result.value.fields };
  });
}

const ISOLATION = { ReadCommitted: "READ COMMITTED", RepeatableRead: "REPEATABLE READ", Serializable: "SERIALIZABLE" } as const;

function inOneTrip(): PostgresHttpConnection {
  const statements = new WeakMap<object, Statement>();
  return {
    query(text, params) {
      const statement = { text, values: [...params] };
      let alone: Promise<PostgresFullResult> | undefined;
      const query: PromiseLike<PostgresFullResult> = {
        then: (done, failed) => (alone ??= send([statement]).then(([result]) => result!)).then(done, failed),
      };
      statements.set(query, statement);
      return query;
    },
    async transaction(queries, { isolationLevel, readOnly }) {
      const results = await send([
        { text: `BEGIN ISOLATION LEVEL ${ISOLATION[isolationLevel]} ${readOnly ? "READ ONLY" : "READ WRITE"}`, values: [] },
        ...queries.map((query) => statements.get(query as object)!),
        { text: "COMMIT", values: [] },
      ]);
      return results.slice(1, -1);
    },
  };
}

/** The store's own transport; each transaction has a connection to itself until it ends. */
function inStoreTrips(url: string): PostgresHttpConnection {
  const createClient = () => {
    let session: Session;
    return {
      async connect() {
        const free = sessions.find(({ waiting }) => waiting === 0);
        session = free ?? await new Promise<Session>((resolve) => { queue.push(resolve); });
        session.waiting = 1;
      },
      async query(config: Statement & { rowMode: "array" }) {
        asked.statements += 1;
        try {
          return await session.client.query(config);
        } catch (error) {
          throw counted(error);
        }
      },
      async end() {
        asked.calls += 1;
        const next = queue.shift();
        if (next) next(session);
        else session.waiting = 0;
      },
    };
  };
  return storeTransport(url, { createClient: createClient as never });
}

/** The store asks for its database by address on every request: a process has one. */
export function connectNativePostgres(): PostgresHttpConnection {
  return connection;
}
