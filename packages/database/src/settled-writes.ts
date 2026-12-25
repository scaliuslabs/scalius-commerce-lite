// Which changes a reader that follows a table by `updated_at` may be shown.
//
// A follower's cursor stands at a second and an id, and it never looks back.
// So a change may be shown only once nothing can be written behind it any more:
// its second is over, and every write that stamped that second can be read. A
// write stamps the time of its statement and is seen when it commits, which on
// some databases is later. Each says in its own way how far that is; whoever is
// unsure waits: a change shown late is seen, one passed by is lost for good.
//
// It holds for times the database wrote (`unixepoch()`). One from the Worker's
// clock is taken before the write is even sent, and no database can answer for it.
import { sql, type SQL } from "drizzle-orm";
import { registeredDatabaseProvider } from "./provider";
import type { Database } from "./types";

/**
 * A PostgreSQL transaction open longer than this no longer holds the followers
 * back: they would stand still for as long as it stays. What it then writes with
 * a time from before may be missed. A shop with such a transaction has a fault
 * already; the log says so.
 */
export const LONGEST_WAIT_SECONDS = 600;
/**
 * Turso: readers read beside a writer, and nothing tells a client who is writing.
 * The client gives a write up after 15 s (`TURSO_DEFAULT_QUERY_TIMEOUT_MS`), so 20.
 * What is left open: a server that commits a write its client had given up on.
 */
export const TURSO_WAIT_SECONDS = 20;

/** The time (whole epoch seconds, as SQL) before which every change is written and readable: show rows whose `updated_at` is below it. */
export async function settledBefore(db: Database): Promise<SQL<number>> {
  switch (registeredDatabaseProvider(db)) {
    // One statement or batch after the other, reads among them: a second that is over is written.
    // (A read replica would not know of the primary's last writes; the store reads the primary.)
    case "d1": return sql<number>`unixepoch()`;
    case "turso": return sql<number>`(unixepoch() - ${sql.raw(String(TURSO_WAIT_SECONDS))})`;
    case "postgres": return postgresSettledBefore(db);
  }
}

/**
 * Asked before the rows, as a statement of its own: who is writing now? A write
 * open at this moment stamps nothing earlier than its transaction's start; one
 * that ended before it is in the later snapshot the rows are read with; one that
 * begins after it stamps a later time. In one statement with the rows it would be
 * wrong: a write may end between their snapshot and the question.
 *
 * - `asked` is taken before the sessions are looked at, and a second is taken
 *   off it: a session has its start a moment before it shows it.
 * - A session of another role hides its start. If its transaction lock
 *   (`pg_locks`, open to all) says it is in one, it holds back as the longest
 *   does. The server's own workers, which have no role, write no rows.
 * - A standby shows its own sessions, not the primary's: it holds back too.
 */
async function postgresSettledBefore(db: Database): Promise<SQL<number>> {
  const [row] = await db.select({
    asked: sql<number>`q.asked`.mapWith(Number),
    oldest: sql<number | null>`q.oldest`,
    hidden: sql<number>`q.hidden`.mapWith(Number),
  }).from(sql`(
    select unixepoch() as asked,
      (select cast(floor(min(extract(epoch from open.xact_start))) as bigint) from pg_stat_activity as open
        where open.datname = current_database() and open.pid <> pg_backend_pid()) as oldest,
      case when pg_is_in_recovery() or exists (
        select 1 from pg_stat_activity as other join pg_locks as held on held.pid = other.pid
        where other.datname = current_database() and other.pid <> pg_backend_pid() and other.usesysid is not null
          and other.xact_start is null and (other.state is null or other.state = 'disabled') and held.locktype = 'virtualxid' and held.granted
      ) then 1 else 0 end as hidden
  ) as q`);
  const { asked, oldest, hidden } = row!;
  const earliest = asked - LONGEST_WAIT_SECONDS;
  const open = hidden ? earliest : Math.min(asked - 1, oldest === null ? asked : Number(oldest));
  if (open <= earliest) {
    console.warn("[settled-writes]", { event: hidden ? "writer_hidden" : "transaction_open_too_long", waitSeconds: LONGEST_WAIT_SECONDS });
  }
  return sql<number>`${sql.raw(String(Math.max(open, earliest)))}`;
}
