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
 * PostgreSQL: a write open longer than this no longer holds the followers back,
 * or every list would stand still for as long as it stays. What it commits after
 * that may be missed. A store with such a transaction has a fault already.
 */
export const LONGEST_WAIT_SECONDS = 600;
/**
 * Turso: readers read beside a writer, and nothing tells a client who is writing.
 * The client gives a write up after 15 s (`TURSO_DEFAULT_QUERY_TIMEOUT_MS`), so 20.
 * What is left open: a server that commits a write its client had given up on.
 */
export const TURSO_WAIT_SECONDS = 20;

/**
 * The time (whole epoch seconds, as SQL) before which every change is written and readable: show rows whose `updated_at` is below it.
 * `begun`: before which every write there was is over, one that has only read so far too. For what a write decided on when it
 * began (the type of an app's record), not for the time it stamps.
 */
export async function settledBefore(db: Database, of: "written" | "begun" = "written"): Promise<SQL<number>> {
  switch (registeredDatabaseProvider(db)) {
    // One statement or batch after the other, reads among them: a second that is over is written.
    // A read replica would not know the primary's last writes: a D1 database with read replication
    // turned on may lose changes here. The store does not turn it on.
    case "d1": return sql<number>`unixepoch()`;
    case "turso": return sql<number>`(unixepoch() - ${sql.raw(String(TURSO_WAIT_SECONDS))})`;
    case "postgres": return sql<number>`${sql.raw(String((await postgresHorizon(db, of)).before))}`;
  }
}

/**
 * Who is writing now? Asked before the rows, as a statement of its own: a write
 * open at this moment is behind the answer; one that ended before it is in the
 * later snapshot the rows are read with; one that begins after it stamps a later
 * time. In one statement with the rows it would be wrong: a write may end between
 * their snapshot and the question.
 *
 * - A transaction that has written (`backend_xid`) counts from its start. One
 *   whose statement runs and has written nothing yet counts from that
 *   statement's start, which is the time it stamps (`statement_timestamp()`,
 *   behind `unixepoch()` and `strftime`). One that began and waits stamps a later
 *   time with whatever it does next. So a dump holds nobody back for the hours it
 *   takes, only for the one table it copies. The server's own workers (autovacuum:
 *   no role) write no rows and do not count.
 * - `asked` is taken before the sessions are looked at, and a second is taken off
 *   it: a session has its time a moment before it shows it.
 * - A session of another role hides its times, but not that it has written, nor
 *   the lock a writing statement takes on its table before it runs (`pg_locks`):
 *   such a one holds back as long as the longest does.
 * - A standby shows its own sessions, not the primary's: it holds back too.
 */
export async function postgresHorizon(db: Database, of: "written" | "begun" = "written"): Promise<{ before: number; waits: "no" | "hidden" | "too_long" }> {
  // A dump that only reads has begun too: the walk of an app's records waits for it as long as the longest does.
  const [since, counted] = of === "begun"
    ? [sql`open.xact_start`, sql`open.xact_start is not null`]
    : [sql`case when open.backend_xid is not null then open.xact_start else open.query_start end`, sql`(open.backend_xid is not null or open.state = 'active')`];
  const [row] = await db.select({
    asked: sql<number>`q.asked`.mapWith(Number),
    oldest: sql<number | string | null>`q.oldest`,
    hidden: sql<number>`q.hidden`.mapWith(Number),
  }).from(sql`(
    select unixepoch() as asked,
      (select cast(floor(min(extract(epoch from ${since}))) as bigint)
        from pg_stat_activity as open
        where open.datname = current_database() and open.pid <> pg_backend_pid() and open.usesysid is not null and ${counted}) as oldest,
      case when pg_is_in_recovery() or exists (
        select 1 from pg_stat_activity as other
        where other.datname = current_database() and other.pid <> pg_backend_pid() and other.usesysid is not null and other.xact_start is null and (other.state is null or other.state = 'disabled')
          and (other.backend_xid is not null or exists (
            select 1 from pg_locks as held where held.pid = other.pid and held.locktype = 'relation' and held.mode = 'RowExclusiveLock'
          ))
      ) then 1 else 0 end as hidden
  ) as q`);
  const { asked, oldest, hidden } = row!;
  const earliest = asked - LONGEST_WAIT_SECONDS;
  const open = Math.min(asked - 1, oldest === null ? asked : Number(oldest));
  if (!hidden && open > earliest) return { before: open, waits: "no" };
  console.warn("[settled-writes]", { event: hidden ? "a_writer_hides_its_start" : "a_transaction_is_open_too_long", listsAreBehindBySeconds: LONGEST_WAIT_SECONDS });
  return { before: earliest, waits: hidden ? "hidden" : "too_long" };
}
