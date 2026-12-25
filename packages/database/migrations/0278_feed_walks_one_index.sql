-- The index of the newest products gets `id`, the tie-break every page of the product feed orders by: Turso sorted
-- every product of the store for the tie, more than a second for a page of a store of 3,000.
DROP INDEX `products_public_newest_idx`;
--> statement-breakpoint
-- rewrites products: one index entry per product
CREATE INDEX `products_public_newest_idx` ON `products` (`is_active`,`deleted_at`,"created_at" DESC,"id" DESC);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (278, '0278_feed_walks_one_index', '454612f24057748d3f2c741f74855fedb206361d410488cca68ffb314a8fc567');
