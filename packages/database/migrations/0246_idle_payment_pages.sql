-- The payment pages a buyer may still pay (created or failed), by when they were last touched:
-- the minute drain ends the ones left alone for a day, and read every such page of the store to find them.
-- rewrites payment_session_attempts: one entry of the new index per page opened or failed and not yet ended, bounded by the last day's payments
CREATE INDEX `payment_session_attempts_idle_idx` ON `payment_session_attempts` (`status`, `updated_at`) WHERE "payment_session_attempts"."status" IN ('created', 'failed');
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (246, '0246_idle_payment_pages', '9eaf329c23771f5a4a7b0bd0219caa43f7516a0bffaabad8cfd018d18ef52ff7');
