-- Where a file is used is asked of every translation, custom field and record too: each of these indexes holds only
-- the rows that name a file, so the question costs what is found and not the table.
-- rewrites custom_field_values: only values that name a file, few in any store
-- rewrites translations: only texts with a picture in them, few in any store
-- rewrites object_records: only records that name a file, bounded by the pictures apps keep
CREATE INDEX "custom_field_values_media_text_idx" ON "custom_field_values" ("definition_id") WHERE position('media' in "custom_field_values"."value") > 0;
--> statement-breakpoint
CREATE INDEX "translations_media_text_idx" ON "translations" ("id") WHERE position('media' in "translations"."fields") > 0;
--> statement-breakpoint
CREATE INDEX "object_records_media_text" ON "object_records" ("type_id","id") WHERE position('media' in "object_records"."data_json") > 0;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (304, '0304_file_use_indexes', 'db4afd9fc1f1534e8a58b7f93f854943a77faab84673e767193601feffe76cb2');
