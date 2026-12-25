-- The staff list of one status (failed, running), newest first, past every other staff run: none is ever deleted.
-- rewrites bulk_runs: one index entry per staff run
CREATE INDEX `bulk_runs_staff_status_idx` ON `bulk_runs` (`status`,`created_at`,`id`) WHERE "bulk_runs"."kind" <> 'app.job';
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (263, '0263_bulk_runs_staff_status', '090c22d452c4dfcaef74431f73dc172b6ceb977cafcdbe5be4c4d879abd72cc7');
