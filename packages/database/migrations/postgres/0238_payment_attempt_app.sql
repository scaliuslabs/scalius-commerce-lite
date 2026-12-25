-- See ../0238_payment_attempt_app.sql.
ALTER TABLE "payment_session_attempts" ADD "app_id" text;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (238, '0238_payment_attempt_app', '969ff98a3d37654105b780df7f67c8361b78d2b51ee9bebee9c09bef19f33e8f');
