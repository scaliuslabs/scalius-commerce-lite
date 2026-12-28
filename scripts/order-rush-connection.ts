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
import { Client, type Client as PgClient } from "pg";
import type { PostgresFullResult, PostgresHttpConnection } from "../packages/database/src/postgres-callbacks";
import { connectNativePostgres as storeTransport } from "../packages/database/src/postgres-native";

export type Trips = "one" | "store";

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

const sessions = new Map<string, Session[]>();
/** Transactions waiting for a connection of their own (`--trips store`). */
const queues = new Map<string, Array<(session: Session) => void>>();
let trips: Trips = "one";

async function openSession(url: string): Promise<Session> {
  const client = new Client({ connectionString: url, pipeline: true, keepAlive: true, application_name: "order-rush" });
  const session = { client, waiting: 0 };
  // A connection the server closed: its transactions fail, the next ones take another, and a new one replaces it.
  client.on("error", () => {
    const open = sessions.get(url);
    if (!open?.includes(session)) return;
    open.splice(open.indexOf(session), 1);
    openSession(url).then((next) => open.push(next), () => undefined);
  });
  await client.connect();
  return session;
}

/** Opens the connections before the first buyer, so no order pays for one. */
export async function openConnections(url: string, count: number, mode: Trips): Promise<void> {
  trips = mode;
  sessions.set(url, await Promise.all(Array.from({ length: count }, () => openSession(url))));
}

export async function closeConnections(): Promise<void> {
  await Promise.all([...sessions.values()].flat().map(({ client }) => client.end()));
  sessions.clear();
}

/** The connection with the least to do. */
function leastBusy(url: string): Session {
  const open = sessions.get(url)!;
  if (open.length === 0) throw Object.assign(new Error("The database closed every connection."), { code: "08006" });
  let best = open[0]!;
  for (const session of open) if (session.waiting < best.waiting) best = session;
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
async function send(url: string, statements: readonly Statement[]): Promise<PostgresFullResult[]> {
  const session = leastBusy(url);
  session.waiting += 1;
  asked.calls += 1;
  asked.statements += statements.length;
  // One write to the socket, not one a statement.
  const { stream } = (session.client as unknown as { connection: { stream: { cork(): void; uncork(): void } } }).connection;
  stream.cork();
  const sent = statements.map((statement) => session.client.query({ ...statement, rowMode: "array" }));
  stream.uncork();
  const settled = await Promise.allSettled(sent);
  session.waiting -= 1;
  return settled.map((result) => {
    if (result.status === "rejected") throw counted(result.reason);
    return { rows: result.value.rows as unknown[][], fields: result.value.fields };
  });
}

const ISOLATION = { ReadCommitted: "READ COMMITTED", RepeatableRead: "REPEATABLE READ", Serializable: "SERIALIZABLE" } as const;

function inOneTrip(url: string): PostgresHttpConnection {
  const statements = new WeakMap<object, Statement>();
  return {
    query(text, params) {
      const statement = { text, values: [...params] };
      let alone: Promise<PostgresFullResult> | undefined;
      const query: PromiseLike<PostgresFullResult> = {
        then: (done, failed) => (alone ??= send(url, [statement]).then(([result]) => result!)).then(done, failed),
      };
      statements.set(query, statement);
      return query;
    },
    async transaction(queries, { isolationLevel, readOnly }) {
      const results = await send(url, [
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
  const queue = queues.get(url) ?? queues.set(url, []).get(url)!;
  const createClient = () => {
    let session: Session;
    return {
      async connect() {
        const free = sessions.get(url)!.find(({ waiting }) => waiting === 0);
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

const connections = new Map<string, PostgresHttpConnection>();

export function connectNativePostgres(url: string): PostgresHttpConnection {
  let connection = connections.get(url);
  if (!connection) connections.set(url, connection = trips === "one" ? inOneTrip(url) : inStoreTrips(url));
  return connection;
}
