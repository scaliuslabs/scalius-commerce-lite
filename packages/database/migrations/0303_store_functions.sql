-- PostgreSQL only: the next order number and "who is writing now" become functions
-- (packages/database/scripts/postgres-store-functions.ts), as the cache clock's own
-- questions are, so no statement of the store names a sequence or another session.
-- D1 and Turso answer both in plain SQL: nothing changes here.
SELECT 1;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (303, '0303_store_functions', '2e14631b9d40b9ef21e195bd6f1df923510263bd8692f7dafe6cfb5f38ebceb9');
