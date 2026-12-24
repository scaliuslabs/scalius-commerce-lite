-- The next background run to take, found by one index seek however many runs
-- wait: an app's timed jobs keep a row each until their time comes.
-- rewrites bulk_runs: one index entry per bulk run and app job, bounded by the retained runs (few on any store before timed jobs)
CREATE INDEX `bulk_runs_due_idx` ON `bulk_runs` (`status`,`lease_until`,`created_at`);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (236, '0236_bulk_runs_due', 'd5683b413bb3ad4ba7208f34a8d85fca194cb43ebbe020a784d947c9198a0206');
