-- See ../0250_newest_first_lists.sql.
CREATE INDEX "gift_cards_created_idx" ON "gift_cards" ("created_at","id");
--> statement-breakpoint
CREATE INDEX "bulk_runs_staff_created_idx" ON "bulk_runs" ("created_at","id") WHERE "bulk_runs"."kind" <> 'app.job';
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (250, '0250_newest_first_lists', '126b8290bf797f8c761f486eb7d9d2367bf1f9dde6992b1a7246cec424a7ac68');
