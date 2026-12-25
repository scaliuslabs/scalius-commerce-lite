-- Each refund keeps the part of it that lets the buyer off nothing (payment-state.ts, `notForgivenOf`), so what an
-- order owes no longer has to be guessed from how much it once received. Until now that part was all of a refund on an
-- order that still owed the rest (a deposit or a part-paid invoice) and none of any other. So it stays, but for a refund
-- that named items or was goodwill: the buyer is not asked for that money again, and those orders owe that much less.
-- rewrites order_payments: one row per refund of an order that still owes money, bounded by the store's part-paid orders with a refund
ALTER TABLE `order_payments` ADD `not_forgiven_minor` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE `order_payments` SET `not_forgiven_minor` = `amount_minor`
WHERE `payment_type` = 'refund' AND `status` IN ('pending', 'refunded')
	AND EXISTS (SELECT 1 FROM `orders` WHERE `orders`.`id` = `order_payments`.`order_id` AND `orders`.`balance_due_minor` > 0)
	AND NOT EXISTS (
		SELECT 1 FROM `order_refunds` AS `why` WHERE `why`.`id` = json_extract(`order_payments`.`metadata`, '$.refundGroupId')
		AND (`why`.`goodwill` = 1 OR EXISTS (SELECT 1 FROM `order_refund_lines` AS `line` WHERE `line`.`refund_id` = `why`.`id`))
	);
--> statement-breakpoint
-- rewrites orders: only those that still owe money and gave some back for named items or as goodwill
-- (they never received their total, so something stays owed and no status changes)
UPDATE `orders` SET `balance_due_minor` = `orders`.`balance_due_minor` - `let_off`.`minor`
FROM (
	SELECT `back`.`order_id` AS `order_id`, sum(`back`.`amount_minor`) AS `minor` FROM `order_payments` AS `back`
	LEFT JOIN `order_payments` AS `source` ON `source`.`id` = json_extract(`back`.`metadata`, '$.sourcePaymentId')
	WHERE `back`.`payment_type` = 'refund' AND `back`.`status` = 'refunded' AND `back`.`not_forgiven_minor` = 0
		AND coalesce(json_extract(`source`.`metadata`, '$.latePayment.counts'), '') <> 'no'
	GROUP BY `back`.`order_id`
) AS `let_off`
WHERE `let_off`.`order_id` = `orders`.`id` AND `orders`.`balance_due_minor` > 0;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (261, '0261_refund_not_forgiven', '6926d12c805a6275e8d2c8a1eb6c99fc96cd53d3c9178c8ab5ba01f3205ffb04');
