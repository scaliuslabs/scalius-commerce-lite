-- A refund that names an item lowers what the store holds and not the order's total, so an order whose
-- delivery charge came down after it was paid no longer reads as paid beyond its total, though it still
-- owes that difference. `owes_rest` marks such refunds, as `order_returns.owes_refund` marks returns,
-- and the trigger marks them again when the store holds more of the order's money.
-- No repair: delivery charges come down only since 0255, not released yet.
ALTER TABLE `order_refunds` ADD `owes_rest` integer DEFAULT false NOT NULL;
--> statement-breakpoint
-- rewrites order_refunds: no entry, no refund has the mark yet
CREATE INDEX `order_refunds_owes_rest_idx` ON `order_refunds` (`order_id`) WHERE "order_refunds"."owes_rest" = 1;
--> statement-breakpoint
CREATE TRIGGER `order_refunds_owe_again`
AFTER UPDATE OF `paid_amount_minor`, `disputed_minor` ON `orders`
WHEN NEW.`paid_amount_minor` - NEW.`disputed_minor` > OLD.`paid_amount_minor` - OLD.`disputed_minor`
BEGIN
  UPDATE `order_refunds` SET `owes_rest` = 1 WHERE `order_id` = NEW.`id` AND `owes_rest` = 0;
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (260, '0260_refunds_owe_rest', 'd0077cdc5354e285c00c24ed6272f8eeb56138d906b8d4fabc452bd5b1d06f25');
