-- What each customer channel answered, kept when a sent message's delivery receipts are deleted.
ALTER TABLE `notification_outbox` ADD `outcomes` text;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (243, '0243_message_outcomes', '41e6808fd39b5e6dc289cdfec34cae8e3fc0a4bb638c91f28b16c43d1af52f77');
