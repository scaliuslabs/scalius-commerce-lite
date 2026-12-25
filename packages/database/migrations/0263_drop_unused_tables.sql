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
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (263, '0263_drop_unused_tables', 'ea25ab68251de527a65327bdeb3d2372363e952c54e901183e8984080aa433de');
