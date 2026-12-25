-- What a payment provider said it kept of a payment (packages/shared money-chain.ts), in the settlement's currency.
-- Null on every payment before it: nobody said.
ALTER TABLE `order_payments` ADD `settlement_fee_minor` integer;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (285, '0285_payment_settlement_fee', '830f88d08b40584390aee017171ac85fd7a558e06355307e51126390065cd209');
