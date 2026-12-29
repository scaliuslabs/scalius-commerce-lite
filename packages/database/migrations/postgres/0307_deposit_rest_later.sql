-- See ../0307_deposit_rest_later.sql.
ALTER TABLE "payment_plans" ADD COLUMN "rest" text COLLATE "C";
--> statement-breakpoint
ALTER TABLE "payment_session_attempts" ADD COLUMN "saved_method_id" text COLLATE "C";
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (307, '0307_deposit_rest_later', '61f49bd43ac24ef4618f41de8a7c19a604f96778dc18d1c512ce498424986687');