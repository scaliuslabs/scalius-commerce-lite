-- See ../0244_idle_payment_pages.sql.
CREATE INDEX "payment_session_attempts_idle_idx" ON "payment_session_attempts" ("status", "updated_at") WHERE "payment_session_attempts"."status" IN ('created', 'failed');
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (244, '0244_idle_payment_pages', '9eaf329c23771f5a4a7b0bd0219caa43f7516a0bffaabad8cfd018d18ef52ff7');
