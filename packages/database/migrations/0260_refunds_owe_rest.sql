-- A refund that names an item lowers what the store holds and not the order's total, so an order whose
-- delivery charge came down after it was paid no longer reads as paid beyond its total, though it still
-- owes that difference. `owes_rest` marks such refunds, as `order_returns.owes_refund` marks returns.
-- No repair: delivery charges come down only since 0255, not released yet.
ALTER TABLE `order_refunds` ADD `owes_rest` integer DEFAULT false NOT NULL;
--> statement-breakpoint
-- rewrites order_refunds: no entry, no refund has the mark yet
CREATE INDEX `order_refunds_owes_rest_idx` ON `order_refunds` (`order_id`) WHERE "order_refunds"."owes_rest" = 1;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (260, '0260_refunds_owe_rest', '3df66bfd4a63ae85fc50b1e40e6914ed16110256722828422752a5cdfbfe47a0');
