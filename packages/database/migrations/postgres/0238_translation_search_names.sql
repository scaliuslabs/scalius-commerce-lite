-- See ../0238_translation_search_names.sql.
ALTER TABLE "translations" ADD COLUMN "search_name" text;
--> statement-breakpoint
CREATE INDEX "translations_search_name_pending_idx" ON "translations" ("id") WHERE "translations"."search_name" IS NULL AND "translations"."resource_type" IN ('product', 'category', 'page');
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (238, '0238_translation_search_names', 'efeeaf20b0a6e556cf23172fa513c052d4ea07958a30fbe4022307690c5beb46');
