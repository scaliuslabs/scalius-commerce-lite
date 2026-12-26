-- See ../0295_lists_by_change.sql.
CREATE INDEX "url_redirects_updated_idx" ON "url_redirects" ("updated_at","id");
--> statement-breakpoint
CREATE INDEX "digital_assets_updated_idx" ON "digital_assets" ("updated_at","id");
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (295, '0295_lists_by_change', '3fb6e1eee9daaa9ca0f9cac2d3b8355d2b88d519e5d311efad48ae26adacf092');
