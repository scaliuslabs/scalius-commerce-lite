-- Three tables of a marketing sender that was never built, empty since they were made, and the one-row counter the
-- dependency-validated cache replaced. No code reads or writes any of them.
DROP TABLE `marketing_contact_slots`;
--> statement-breakpoint
DROP TABLE `marketing_run_recipients`;
--> statement-breakpoint
DROP TABLE `marketing_runs`;
--> statement-breakpoint
DROP TABLE `cache_generation`;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (266, '0266_drop_unused_tables', '09e68950f2dd7fd72e4ba453a5d2f6d152eee0fc5f72daf37215f904eb851460');
