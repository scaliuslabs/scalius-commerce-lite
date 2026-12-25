-- The gift card list without a filter and the list of what staff ran in bulk
-- read newest first from an index instead of sorting every row
-- (gift-cards/admin.ts, routes/admin/resources-bulk.ts).
-- rewrites gift_cards: one index entry for each gift card the store ever issued
-- rewrites bulk_runs: one index entry for each bulk change staff ever ran
CREATE INDEX `gift_cards_created_idx` ON `gift_cards` (`created_at`,`id`);
--> statement-breakpoint
CREATE INDEX `bulk_runs_staff_created_idx` ON `bulk_runs` (`created_at`,`id`) WHERE "bulk_runs"."kind" <> 'app.job';
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (252, '0252_newest_first_lists', '126b8290bf797f8c761f486eb7d9d2367bf1f9dde6992b1a7246cec424a7ac68');
