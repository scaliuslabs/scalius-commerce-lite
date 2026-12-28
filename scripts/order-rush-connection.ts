/**
 * The way to the database of order-rush.mjs's buyers, handed to the API Worker as a host hands over its own
 * (`env.POSTGRES_CONNECTION`), so that it does not cap the rate:
 *
 * - a transaction (BEGIN, its statements, COMMIT) goes out whole, in one trip. The store's transactions are complete
 *   before they start, and PostgreSQL turns the COMMIT of a failed one into a rollback;
 * - connections stay open, and the next buyer's transaction follows the last one without waiting for its answer. How
 *   many transactions the database works on at once is the number of connections.
 *
 * `--trips store` keeps the store's own transport on the same open connections: each transaction then has one to
 * itself for as many trips as the store takes. `--plans new` leaves out the names the store gives its statements, so
 * PostgreSQL plans each anew, as it must behind a way that keeps no connection.
 */
import { Client, type Client as PgClient } from "pg";
import type { PostgresConnection, PostgresFullResult, PostgresStatement } from "../packages/database/src/postgres-connection";
import { connectNativePostgres } from "../packages/database/src/postgres-native";

export type Trips = "one" | "store";
export type Plans = "new" | "kept";

interface Session {
  client: PgClient;
  /** Transactions sent and not answered yet. */
  waiting: number;
}

/** What this process asked of the databases: calls (a transaction or a read alone), and the store's statements in them. */
export const asked = { calls: 0, statements: 0 };
/** What they refused, by SQLSTATE and constraint. The store runs many of these again: a buyer may never hear of one. */
export const refused: Record<string, number> = {};

const sessions: Session[] = [];
/** Transactions waiting for a connection of their own (`--trips store`). */
const queue: Array<(session: Session) => void> = [];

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

/** Opens the connections before the first buyer, so no order pays for one. */
export async function openConnections(url: string, count: number, trips: Trips, plans: Plans): Promise<PostgresConnection> {
  sessions.push(...await Promise.all(Array.from({ length: count }, () => openSession(url))));
  const connection = trips === "one" ? inOneTrip : inStoreTrips(url);
  return {
    async run(statements, how) {
      asked.calls += 1;
      asked.statements += statements.length;
      try {
        return await connection.run(plans === "kept" ? statements : statements.map(({ text, values }) => ({ text, values })), how);
      } catch (error) {
        const { code = "none", constraint } = error as { code?: string; constraint?: string };
        const name = constraint ? `${code} ${constraint}` : code;
        refused[name] = (refused[name] ?? 0) + 1;
        throw error;
      }
    },
  };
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

const ISOLATION = { ReadCommitted: "READ COMMITTED", RepeatableRead: "REPEATABLE READ" } as const;

/** Sends a transaction together and answers with its results, or with the first refusal: the cause of the rest. */
const inOneTrip: PostgresConnection = {
  async run(statements, { isolation, readOnly }) {
    const session = leastBusy();
    session.waiting += 1;
    const whole: PostgresStatement[] = [
      { text: `BEGIN ISOLATION LEVEL ${ISOLATION[isolation]} ${readOnly ? "READ ONLY" : "READ WRITE"}`, values: [] },
      ...statements,
      { text: "COMMIT", values: [] },
    ];
    // One write to the socket, not one a statement.
    const { stream } = (session.client as unknown as { connection: { stream: { cork(): void; uncork(): void } } }).connection;
    stream.cork();
    const sent = whole.map(({ text, values, name }) => session.client.query({ text, values: [...values], name, rowMode: "array" }));
    stream.uncork();
    const settled = await Promise.allSettled(sent);
    session.waiting -= 1;
    return settled.map((result): PostgresFullResult => {
      if (result.status === "rejected") throw result.reason;
      return { rows: result.value.rows as unknown[][], fields: result.value.fields };
    }).slice(1, -1);
  },
};

/** The store's own transport; each transaction has a connection to itself until it ends. */
function inStoreTrips(url: string): PostgresConnection {
  const createClient = () => {
    let session: Session;
    return {
      async connect() {
        const free = sessions.find(({ waiting }) => waiting === 0);
        session = free ?? await new Promise<Session>((resolve) => { queue.push(resolve); });
        session.waiting = 1;
      },
      query: (config: object) => session.client.query(config as never),
      async end() {
        const next = queue.shift();
        if (next) next(session);
        else session.waiting = 0;
      },
    };
  };
  return connectNativePostgres(url, { createClient: createClient as never });
}
