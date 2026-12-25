-- Goods that came back are no part of what the buyer pays for (payments/payment-state.ts): an order that still owes money
-- owes their worth less, as every later write says. Their worth less every refund that was no gift and less what staff
-- kept: where a refund paid for items the buyer kept, that takes off too little, never too much, until the next write.
-- rewrites orders: only those that still owe money and had goods back
UPDATE `orders` SET
	`balance_due_minor` = CASE WHEN `less`.`minor` < `orders`.`balance_due_minor` THEN `orders`.`balance_due_minor` - `less`.`minor` ELSE 0 END,
	`payment_status` = CASE WHEN `less`.`minor` < `orders`.`balance_due_minor` OR `orders`.`paid_amount_minor` <= 0 THEN `orders`.`payment_status`
		WHEN `less`.`forgiven` > 0 AND `orders`.`paid_amount_minor` < `orders`.`total_amount_minor` THEN 'partially_refunded' ELSE 'paid' END,
	`version` = `orders`.`version` + 1
FROM (
	SELECT `goods`.`order_id` AS `order_id`, `goods`.`worth` - `goods`.`paid_back` - `goods`.`kept` AS `minor`, `goods`.`forgiven` AS `forgiven` FROM (
		SELECT `o`.`id` AS `order_id`,
			(SELECT sum((`item`.`line_subtotal_minor` - `item`.`discount_amount_minor` + CASE WHEN `o`.`prices_include_tax` = 1 THEN 0 ELSE `item`.`tax_amount_minor` END) * `back`.`units` / `item`.`quantity`)
				FROM (
					SELECT `line`.`order_item_id` AS `order_item_id`, CAST(sum(`line`.`received_quantity`) AS INTEGER) AS `units` FROM `order_return_lines` AS `line`
					INNER JOIN `order_returns` AS `return` ON `return`.`id` = `line`.`return_id` AND `return`.`status` NOT IN ('cancelled', 'rejected')
					WHERE `line`.`order_id` = `o`.`id` GROUP BY `line`.`order_item_id`
				) AS `back` INNER JOIN `order_items` AS `item` ON `item`.`id` = `back`.`order_item_id` WHERE `item`.`quantity` > 0) AS `worth`,
			coalesce((SELECT sum(`given`.`amount_minor` - `given`.`not_forgiven_minor`) FROM `order_payments` AS `given`
				LEFT JOIN `refund_attempts` AS `try` ON `try`.`refund_payment_id` = `given`.`id` LEFT JOIN `order_refunds` AS `why` ON `why`.`id` = `try`.`refund_group_id`
				WHERE `given`.`order_id` = `o`.`id` AND `given`.`payment_type` = 'refund' AND `given`.`status` = 'refunded' AND coalesce(`why`.`goodwill`, 0) = 0), 0) AS `paid_back`,
			coalesce((SELECT sum(`off`.`amount_minor` - `off`.`not_forgiven_minor`) FROM `order_payments` AS `off`
				WHERE `off`.`order_id` = `o`.`id` AND `off`.`payment_type` = 'refund' AND `off`.`status` = 'refunded'), 0) AS `forgiven`,
			coalesce((SELECT sum(CAST(coalesce(json_extract(`kept`.`data`, '$.returnedMinor'), json_extract(`kept`.`data`, '$.amountMinor')) AS INTEGER)) FROM `order_events` AS `kept`
				WHERE `kept`.`order_id` = `o`.`id` AND `kept`.`kind` = 'refund_kept'), 0) AS `kept`
		FROM `orders` AS `o` WHERE `o`.`balance_due_minor` > 0 AND `o`.`status` <> 'cancelled'
			AND `o`.`id` IN (SELECT `order_id` FROM `order_return_lines` WHERE `received_quantity` > 0)
	) AS `goods` WHERE `goods`.`worth` > `goods`.`paid_back` + `goods`.`kept`
) AS `less`
WHERE `less`.`order_id` = `orders`.`id`;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (270, '0270_returned_goods_not_due', '9f040409d57b5bd158115c06be995d16cf21cd20b5d98cf4877b2e263443b538');
