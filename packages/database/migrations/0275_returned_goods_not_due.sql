-- Goods that came back are no part of what the buyer pays for (payments/payment-state.ts): an order that still owes money
-- owes their worth less, as every later write says (`unsettledGoodsMinorSql`, order-kernel/return-owed.ts): their worth,
-- less what refunds paid for them (never what a refund gave as a gift, for items the buyer kept or for delivery) and less what staff kept.
-- A refund that said nothing of what it was for never leaves the buyer owing it again.
-- rewrites orders: only those that still owe money and had goods back
UPDATE `orders` SET
	`balance_due_minor` = CASE WHEN `less`.`minor` < `orders`.`balance_due_minor` THEN `orders`.`balance_due_minor` - `less`.`minor` ELSE 0 END,
	`payment_status` = CASE WHEN `less`.`minor` < `orders`.`balance_due_minor` OR `orders`.`paid_amount_minor` <= 0 THEN `orders`.`payment_status`
		WHEN `less`.`forgiven` > 0 AND `orders`.`paid_amount_minor` < `orders`.`total_amount_minor` THEN 'partially_refunded' ELSE 'paid' END,
	`version` = `orders`.`version` + 1
FROM (
	SELECT `goods`.`order_id` AS `order_id`, `goods`.`forgiven` AS `forgiven`,
		CASE WHEN `goods`.`returned` - `goods`.`forgiven` + `goods`.`other` > `goods`.`kept` THEN `goods`.`returned` - `goods`.`forgiven` + `goods`.`other` - `goods`.`kept` ELSE 0 END
			+ `goods`.`forgiven` - `goods`.`told` AS `minor` FROM (
		SELECT `orders`.`id` AS `order_id`,
			(SELECT sum((`back`.`net`) * `back`.`units` / `back`.`quantity`) FROM (
				SELECT `item`.`line_subtotal_minor` - `item`.`discount_amount_minor` + CASE WHEN `orders`.`prices_include_tax` = 1 THEN 0 ELSE `item`.`tax_amount_minor` END AS `net`, `item`.`quantity` AS `quantity`,
					coalesce((SELECT CAST(sum(`line`.`received_quantity`) AS INTEGER) FROM `order_return_lines` AS `line` INNER JOIN `order_returns` AS `return` ON `return`.`id` = `line`.`return_id`
							WHERE `line`.`order_item_id` = `item`.`id` AND `return`.`status` NOT IN ('cancelled', 'rejected')), 0) AS `units`
				FROM `order_items` AS `item` WHERE `item`.`order_id` = `orders`.`id` AND `item`.`quantity` > 0) AS `back`) AS `returned`,
			coalesce((SELECT sum(`off`.`amount_minor` - `off`.`not_forgiven_minor`) FROM `order_payments` AS `off`
				WHERE `off`.`order_id` = `orders`.`id` AND `off`.`payment_type` = 'refund' AND `off`.`status` = 'refunded'
					AND NOT EXISTS (SELECT 1 FROM `order_payments` AS `late` WHERE `late`.`id` = json_extract(`off`.`metadata`, '$.sourcePaymentId') AND coalesce(json_extract(`late`.`metadata`, '$.latePayment.counts'), '') = 'no')), 0) AS `forgiven`,
			coalesce((SELECT sum(`out`.`amount_minor` - `out`.`not_forgiven_minor`) FROM `order_refunds` AS `made`
				INNER JOIN `refund_attempts` AS `try` ON `try`.`refund_group_id` = `made`.`id`
				INNER JOIN `order_payments` AS `out` ON `out`.`id` = `try`.`refund_payment_id` AND `out`.`status` = 'refunded'
				INNER JOIN `order_payments` AS `late` ON `late`.`id` = `try`.`source_payment_id` AND NOT coalesce(json_extract(`late`.`metadata`, '$.latePayment.counts'), '') = 'no'
				WHERE `made`.`order_id` = `orders`.`id` AND `made`.`status` <> 'failed'
					AND (`made`.`goodwill` = 1 OR EXISTS (SELECT 1 FROM `order_refund_lines` AS `names` WHERE `names`.`refund_id` = `made`.`id`))), 0) AS `told`,
			(SELECT coalesce(sum(CASE WHEN `gave`.`goodwill` = 1 OR `gave`.`left_out` > 0 THEN `gave`.`beside` ELSE 0 END), 0)
				+ CASE WHEN coalesce(sum(CASE WHEN `gave`.`goodwill` = 0 AND `gave`.`left_out` = 0 AND `gave`.`units` > 0 THEN `gave`.`beside` ELSE 0 END), 0) < `orders`.`shipping_amount_minor`
					THEN coalesce(sum(CASE WHEN `gave`.`goodwill` = 0 AND `gave`.`left_out` = 0 AND `gave`.`units` > 0 THEN `gave`.`beside` ELSE 0 END), 0) ELSE `orders`.`shipping_amount_minor` END
				FROM (
					SELECT `refund`.`goodwill` AS `goodwill`, `refund`.`units` AS `units`, `refund`.`left_out` AS `left_out`,
						CASE WHEN `refund`.`goodwill` = 1 THEN `refund`.`given` WHEN `refund`.`back` < `refund`.`given` THEN `refund`.`given` - `refund`.`back` ELSE 0 END AS `beside`
					FROM (
						SELECT min(`split`.`goodwill`) AS `goodwill`, min(`split`.`given`) AS `given`, sum(`split`.`units`) AS `units`, sum(`split`.`units` - `split`.`back`) AS `left_out`,
							sum(CASE WHEN `split`.`back` > 0 THEN (`split`.`net`) * (`split`.`before` + `split`.`back`) / `split`.`quantity` - (`split`.`net`) * `split`.`before` / `split`.`quantity` ELSE 0 END) AS `back`
						FROM (
							SELECT `named`.*, CASE WHEN `named`.`received` <= `named`.`before` THEN 0
								WHEN `named`.`received` - `named`.`before` < `named`.`had_left` THEN `named`.`received` - `named`.`before` ELSE `named`.`had_left` END AS `back`
							FROM (
								SELECT `made`.`id` AS `refund_id`, `made`.`goodwill` AS `goodwill`,
									coalesce((SELECT sum(`out`.`amount_minor` - `out`.`not_forgiven_minor`) FROM `refund_attempts` AS `try`
										INNER JOIN `order_payments` AS `out` ON `out`.`id` = `try`.`refund_payment_id` AND `out`.`status` = 'refunded'
										INNER JOIN `order_payments` AS `late` ON `late`.`id` = `try`.`source_payment_id` AND NOT coalesce(json_extract(`late`.`metadata`, '$.latePayment.counts'), '') = 'no'
										WHERE `try`.`refund_group_id` = `made`.`id`), 0) AS `given`,
									coalesce(`names`.`quantity`, 0) AS `units`, coalesce(`names`.`quantity` - `names`.`unsent_quantity`, 0) AS `had_left`,
									`item`.`line_subtotal_minor` - `item`.`discount_amount_minor` + CASE WHEN `orders`.`prices_include_tax` = 1 THEN 0 ELSE `item`.`tax_amount_minor` END AS `net`, `item`.`quantity` AS `quantity`,
									coalesce((SELECT CAST(sum(`first_line`.`quantity` - `first_line`.`unsent_quantity`) AS INTEGER) FROM `order_refund_lines` AS `first_line`
										INNER JOIN `order_refunds` AS `first` ON `first`.`id` = `first_line`.`refund_id` WHERE `first_line`.`order_item_id` = `names`.`order_item_id` AND `first`.`status` <> 'failed'
											AND (`first`.`created_at` < `made`.`created_at` OR (`first`.`created_at` = `made`.`created_at` AND `first`.`id` < `made`.`id`))), 0) AS `before`,
									coalesce((SELECT CAST(sum(`line`.`received_quantity`) AS INTEGER) FROM `order_return_lines` AS `line` INNER JOIN `order_returns` AS `return` ON `return`.`id` = `line`.`return_id`
							WHERE `line`.`order_item_id` = `item`.`id` AND `return`.`status` NOT IN ('cancelled', 'rejected')), 0) AS `received`
								FROM `order_refunds` AS `made` LEFT JOIN `order_refund_lines` AS `names` ON `names`.`refund_id` = `made`.`id` LEFT JOIN `order_items` AS `item` ON `item`.`id` = `names`.`order_item_id`
								WHERE `made`.`order_id` = `orders`.`id` AND `made`.`status` <> 'failed'
							) AS `named`
						) AS `split` GROUP BY `split`.`refund_id`
					) AS `refund`
				) AS `gave`) AS `other`,
			coalesce((SELECT sum(CAST(coalesce(json_extract(`kept`.`data`, '$.returnedMinor'), json_extract(`kept`.`data`, '$.amountMinor')) AS INTEGER)) FROM `order_events` AS `kept`
				WHERE `kept`.`order_id` = `orders`.`id` AND `kept`.`kind` = 'refund_kept'), 0) AS `kept`
		FROM `orders` WHERE `orders`.`balance_due_minor` > 0 AND `orders`.`status` <> 'cancelled'
			AND `orders`.`id` IN (SELECT `order_id` FROM `order_return_lines` WHERE `received_quantity` > 0)
	) AS `goods`
) AS `less`
WHERE `less`.`order_id` = `orders`.`id` AND `less`.`minor` > 0;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (275, '0275_returned_goods_not_due', '52496252d7eab056237f1119703871060bd1f83cb4bc3f7ff8c1f1d6b29f1212');
