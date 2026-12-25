-- See ../0242_message_outcomes.sql.
ALTER TABLE "notification_outbox" ADD COLUMN "outcomes" text;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (242, '0242_message_outcomes', '41e6808fd39b5e6dc289cdfec34cae8e3fc0a4bb638c91f28b16c43d1af52f77');
