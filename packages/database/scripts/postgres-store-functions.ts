/**
 * The two questions the store asks PostgreSQL that plain SQL cannot answer, as functions beside the cache clock's two
 * (`cache_dep_next_seq`, `cache_dep_compact`, cache-dep-triggers.ts). A sequence, a lock or another session is named in
 * these four alone (postgres-plain-sql.test.ts), so whoever copies, moves or watches a store's database knows every
 * place that is more than tables, rows and rules.
 */

/** The migration that brought them. */
export const POSTGRES_STORE_FUNCTIONS_MIGRATION = "0303_store_functions";

export const POSTGRES_STORE_FUNCTIONS_SQL: readonly string[] = [
  // Called inside the order's INSERT. A rolled back order leaves a gap.
  `CREATE OR REPLACE FUNCTION scalius_compat."next_order_number"()
RETURNS bigint
LANGUAGE sql
AS $next_order_number$ SELECT nextval('scalius_compat.order_number_seq') $next_order_number$;`,
  /**
   * Who is writing now, and so before which second nothing can be written any more (src/settled-writes.ts).
   * `writers`: 'written' as below; 'begun' counts every open transaction from its start, a dump that only reads too.
   *
   * - A transaction that has written (`backend_xid`) counts from its start. One
   *   whose statement runs and has written nothing yet counts from that
   *   statement's start, which is the time it stamps (`statement_timestamp()`,
   *   behind `unixepoch()` and `strftime`). One that began and waits stamps a later
   *   time with whatever it does next. So a dump holds nobody back for the hours it
   *   takes, only for the one table it copies. The server's own workers (autovacuum:
   *   no role) write no rows and do not count.
   * - `asked` is the start of the caller's statement, before the sessions are looked
   *   at, and a second is taken off it: a session has its time a moment before it shows it.
   * - A session of another role hides its times, but not that it has written, nor
   *   the lock a writing statement takes on its table before it runs (`pg_locks`):
   *   such a one holds back as long as the longest does.
   * - A standby shows its own sessions, not the primary's: it holds back too.
   */
  `CREATE OR REPLACE FUNCTION scalius_compat."settled_before"(writers text, longest_wait_seconds bigint, OUT "before" bigint, OUT "waits" text)
LANGUAGE sql
AS $settled_before$
  SELECT
    CASE WHEN found.hidden OR found.open <= found.asked - longest_wait_seconds THEN found.asked - longest_wait_seconds ELSE found.open END,
    CASE WHEN found.hidden THEN 'hidden' WHEN found.open <= found.asked - longest_wait_seconds THEN 'too_long' ELSE 'no' END
  FROM (
    SELECT unixepoch() AS asked,
      least(unixepoch() - 1, (
        SELECT floor(min(extract(epoch FROM CASE WHEN writers = 'begun' OR writer.backend_xid IS NOT NULL THEN writer.xact_start ELSE writer.query_start END)))::bigint
        FROM pg_stat_activity AS writer
        WHERE writer.datname = current_database() AND writer.pid <> pg_backend_pid() AND writer.usesysid IS NOT NULL
          AND (writer.backend_xid IS NOT NULL OR (writers = 'begun' AND writer.xact_start IS NOT NULL) OR (writers = 'written' AND writer.state = 'active'))
      )) AS open,
      pg_is_in_recovery() OR EXISTS (
        SELECT 1 FROM pg_stat_activity AS other
        WHERE other.datname = current_database() AND other.pid <> pg_backend_pid() AND other.usesysid IS NOT NULL
          AND other.xact_start IS NULL AND (other.state IS NULL OR other.state = 'disabled')
          AND (other.backend_xid IS NOT NULL OR EXISTS (
            SELECT 1 FROM pg_locks AS held WHERE held.pid = other.pid AND held.locktype = 'relation' AND held.mode = 'RowExclusiveLock'
          ))
      ) AS hidden
  ) AS found
$settled_before$;`,
];
