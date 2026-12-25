-- See ../0283_feed_walks_one_index.sql.
DROP INDEX "products_public_newest_idx";
--> statement-breakpoint
CREATE INDEX "products_public_newest_idx" ON "products" ("is_active","deleted_at","created_at" DESC,"id" DESC);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (283, '0283_feed_walks_one_index', '454612f24057748d3f2c741f74855fedb206361d410488cca68ffb314a8fc567');
