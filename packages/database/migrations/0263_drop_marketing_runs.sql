-- Three tables of a marketing sender that was never built: nothing has ever written or read a row of them, so they are empty.
DROP TABLE `marketing_contact_slots`;
--> statement-breakpoint
DROP TABLE `marketing_run_recipients`;
--> statement-breakpoint
DROP TABLE `marketing_runs`;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (263, '0263_drop_marketing_runs', 'ea25ab68251de527a65327bdeb3d2372363e952c54e901183e8984080aa433de');
