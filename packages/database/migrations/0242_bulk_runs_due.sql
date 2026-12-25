-- An app's timed jobs keep a row each until their time and 90 days after, so
-- each read of bulk_runs gets an index that holds only the rows it wants: the
-- next due run, the staff list, one app job's runs, the expired jobs.
DROP INDEX `bulk_runs_status_created_idx`;
--> statement-breakpoint
-- rewrites bulk_runs: one index entry per bulk run and app job, bounded by the retained runs (few on any store before timed jobs)
CREATE INDEX `bulk_runs_due_idx` ON `bulk_runs` (`status`,`lease_until`,`created_at`);
--> statement-breakpoint
-- rewrites bulk_runs: one index entry per staff run
CREATE INDEX `bulk_runs_staff_idx` ON `bulk_runs` (`created_at`,`id`) WHERE "bulk_runs"."kind" <> 'app.job';
--> statement-breakpoint
-- rewrites bulk_runs: one row per app job of the store so far (imports staff started, a few)
UPDATE `bulk_runs` SET `created_by` = `created_by` || ':' || json_extract(`input`, '$.name') WHERE `kind` = 'app.job';
--> statement-breakpoint
-- rewrites bulk_runs: one index entry per app job
CREATE INDEX `bulk_runs_app_jobs_idx` ON `bulk_runs` (`created_by`,`created_at`,`id`) WHERE "bulk_runs"."kind" = 'app.job';
--> statement-breakpoint
-- rewrites bulk_runs: one index entry per finished app job
CREATE INDEX `bulk_runs_finished_jobs_idx` ON `bulk_runs` (`finished_at`) WHERE "bulk_runs"."kind" = 'app.job' AND "bulk_runs"."finished_at" IS NOT NULL;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (242, '0242_bulk_runs_due', 'f875f0c0571617ff58363b6830cafc5074557da1467fc6453bc3baadacf79f20');
