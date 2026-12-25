-- The app that charged a saved card, on the charge's attempt
-- (packages/core/src/modules/payments/saved-method-charges.ts): an app may
-- capture or void only what its own charges hold. Charges made before this
-- have none: staff capture or void them.
ALTER TABLE `payment_session_attempts` ADD `app_id` text;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (241, '0241_payment_attempt_app', '969ff98a3d37654105b780df7f67c8361b78d2b51ee9bebee9c09bef19f33e8f');
