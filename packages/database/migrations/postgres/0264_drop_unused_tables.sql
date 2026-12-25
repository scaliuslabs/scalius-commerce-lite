-- See ../0264_drop_unused_tables.sql.
DROP TABLE "marketing_contact_slots";
--> statement-breakpoint
DROP TABLE "marketing_run_recipients";
--> statement-breakpoint
DROP TABLE "marketing_runs";
--> statement-breakpoint
DROP TABLE "cache_generation";
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (264, '0264_drop_unused_tables', '09e68950f2dd7fd72e4ba453a5d2f6d152eee0fc5f72daf37215f904eb851460');
