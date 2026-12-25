-- Each refund keeps the part of it that lets the buyer off nothing (payment-state.ts, `notForgivenOf`), so what an
-- order owes no longer has to be guessed from how much it once received. Until now that part was all of a refund on an
-- order that still owed the rest (a deposit or a part-paid invoice) and none of any other, except one still on its way
-- that gives everything back and closes the order.
-- rewrites order_payments: one row per refund of an order that still owes money, bounded by the store's part-paid orders with a refund
ALTER TABLE `order_payments` ADD `not_forgiven_minor` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE `order_payments` SET `not_forgiven_minor` = `amount_minor`
WHERE `payment_type` = 'refund' AND `status` IN ('pending', 'refunded') AND EXISTS (
	SELECT 1 FROM `orders` WHERE `orders`.`id` = `order_payments`.`order_id` AND `orders`.`balance_due_minor` > 0
	AND (`order_payments`.`status` = 'refunded' OR `orders`.`payment_terms_days` IS NOT NULL OR `orders`.`paid_amount_minor` > (
		SELECT sum(`claimed`.`amount_minor`) FROM `order_payments` AS `claimed`
		WHERE `claimed`.`order_id` = `orders`.`id` AND `claimed`.`payment_type` = 'refund' AND `claimed`.`status` = 'pending'))
);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (243, '0243_refund_not_forgiven', '6926d12c805a6275e8d2c8a1eb6c99fc96cd53d3c9178c8ab5ba01f3205ffb04');
