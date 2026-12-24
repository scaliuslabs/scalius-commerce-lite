-- See ../0236_bulk_runs_due.sql.
CREATE INDEX "bulk_runs_due_idx" ON "bulk_runs" ("status","lease_until","created_at");
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (236, '0236_bulk_runs_due', 'd5683b413bb3ad4ba7208f34a8d85fca194cb43ebbe020a784d947c9198a0206');
