-- A buyer finds a product, category or page by its name in their language.
-- Each translation keeps its name as search reads it, computed where it is
-- saved, and the search text's names are read from there by the statement that
-- stores them (packages/core/src/search/translated-names.ts). A translation
-- saved before this has none: the scheduled search-text backfill computes it,
-- a slice at a time within the day's index-write ceiling, through this index,
-- and stores the names of its resource in the same batch.
-- rewrites translations: one entry of the new partial index per existing product, category or page translation (option and SKU translations have none), removed as the backfill names it
ALTER TABLE `translations` ADD `search_name` text;
--> statement-breakpoint
CREATE INDEX `translations_search_name_pending_idx` ON `translations` (`id`) WHERE "translations"."search_name" IS NULL AND "translations"."resource_type" IN ('product', 'category', 'page');
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (238, '0238_translation_search_names', 'efeeaf20b0a6e556cf23172fa513c052d4ea07958a30fbe4022307690c5beb46');
