-- See ../0303_store_functions.sql.
CREATE OR REPLACE FUNCTION scalius_compat."next_order_number"()
RETURNS bigint
LANGUAGE sql
AS $next_order_number$ SELECT nextval('scalius_compat.order_number_seq') $next_order_number$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."settled_before"(writers text, longest_wait_seconds bigint, OUT "before" bigint, OUT "waits" text)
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
$settled_before$;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (303, '0303_store_functions', '2e14631b9d40b9ef21e195bd6f1df923510263bd8692f7dafe6cfb5f38ebceb9');
