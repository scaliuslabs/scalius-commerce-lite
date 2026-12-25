-- See ../0262_bulk_runs_due.sql.
DROP INDEX "bulk_runs_status_created_idx";
--> statement-breakpoint
CREATE INDEX "bulk_runs_due_idx" ON "bulk_runs" ("status","lease_until","created_at");
--> statement-breakpoint
UPDATE "bulk_runs" SET "created_by" = "created_by" || ':' || ("input"::jsonb ->> 'name') WHERE "kind" = 'app.job';
--> statement-breakpoint
CREATE INDEX "bulk_runs_app_jobs_idx" ON "bulk_runs" ("created_by","created_at","id") WHERE "kind" = 'app.job';
--> statement-breakpoint
CREATE INDEX "bulk_runs_finished_jobs_idx" ON "bulk_runs" ("finished_at") WHERE "kind" = 'app.job' AND "finished_at" IS NOT NULL;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (262, '0262_bulk_runs_due', 'd050e77532348baa14589ac5fe2375095b089430bff2ccf03ab6f5e6bfc43aa6');
