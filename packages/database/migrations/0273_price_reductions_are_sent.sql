-- A refund that names units keeps them in the store only when it gives back what they cost the buyer. One that
-- gives less lowers their price (`price_reduction`, each line's share in `lowered_minor`): they are still sent and
-- may be named again. A line now keeps how many of its units were back when the refund was made
-- (`back_quantity`), in place of how many had not left: what is still to send then follows from what was ordered,
-- handed over, received back and refunded, whatever the order staff note them in (packages/core
-- order-kernel/units-left.ts reads the same number).
-- rewrites order_refunds: only refunds that name items and gave less than their price, bounded by the refunds that name items
-- rewrites order_refund_lines: the lines of price reductions and of refunds made after a return, bounded by the refunds that name items
ALTER TABLE `order_refunds` ADD `price_reduction` integer DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE `order_refund_lines` ADD `back_quantity` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `order_refund_lines` ADD `lowered_minor` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
DROP TRIGGER `order_refund_lines_update_blocked`;
--> statement-breakpoint
DROP TRIGGER `order_refund_lines_bounds_insert`;
--> statement-breakpoint
DROP TRIGGER `order_fulfillment_lines_bounds_insert`;
--> statement-breakpoint
UPDATE `order_refunds` SET `price_reduction` = 1
WHERE `goodwill` = 0 AND `amount_minor` < (
    SELECT coalesce(sum((item.`line_subtotal_minor` - item.`discount_amount_minor` + CASE WHEN sold.`prices_include_tax` = 1 THEN 0 ELSE item.`tax_amount_minor` END) * line.`quantity` / item.`quantity`), 0) FROM `order_refund_lines` AS line
    INNER JOIN `order_items` AS item ON item.`id` = line.`order_item_id`
    INNER JOIN `orders` AS sold ON sold.`id` = line.`order_id`
    WHERE line.`refund_id` = `order_refunds`.`id`
  ) AND EXISTS (
    SELECT 1 FROM `order_refund_lines` AS line WHERE line.`refund_id` = `order_refunds`.`id` AND line.`quantity` > (
      SELECT coalesce(sum(back.`received_quantity`), 0)
      FROM `order_return_lines` AS back INNER JOIN `order_returns` AS ret ON ret.`id` = back.`return_id`
      WHERE back.`order_item_id` = line.`order_item_id` AND ret.`status` NOT IN ('cancelled', 'rejected') AND coalesce(ret.`receiving_started_at`, ret.`completed_at`, ret.`created_at`) <= `order_refunds`.`created_at`
    )
  ) AND NOT EXISTS (
    SELECT 1 FROM `orders` AS closed WHERE closed.`id` = `order_refunds`.`order_id` AND closed.`paid_amount_minor` <= 0
      AND NOT EXISTS (SELECT 1 FROM `order_refunds` AS later WHERE later.`order_id` = closed.`id` AND (later.`created_at` > `order_refunds`.`created_at`
        OR (later.`created_at` = `order_refunds`.`created_at` AND later.`id` > `order_refunds`.`id`)))
  );
--> statement-breakpoint
UPDATE `order_refund_lines` SET `back_quantity` = placed.`for_back`
FROM (
  WITH RECURSIVE named AS (
    SELECT line.`id` AS `id`, line.`order_item_id` AS `item`, line.`quantity` AS `units`,
      row_number() OVER (PARTITION BY line.`order_item_id` ORDER BY refund.`created_at`, refund.`id`) AS `nth`,
      (
        SELECT coalesce(sum(back.`received_quantity`), 0)
        FROM `order_return_lines` AS back INNER JOIN `order_returns` AS ret ON ret.`id` = back.`return_id`
        WHERE back.`order_item_id` = line.`order_item_id` AND ret.`status` NOT IN ('cancelled', 'rejected') AND coalesce(ret.`receiving_started_at`, ret.`completed_at`, ret.`created_at`) <= refund.`created_at`
      ) AS `came_back`
    FROM `order_refund_lines` AS line
    INNER JOIN `order_refunds` AS refund ON refund.`id` = line.`refund_id`
    WHERE refund.`status` <> 'failed'
  ), walked AS (
    SELECT named.`id`, named.`item`, named.`nth`, min(named.`units`, named.`came_back`) AS `for_back`, min(named.`units`, named.`came_back`) AS `so_far`
    FROM named WHERE named.`nth` = 1
    UNION ALL
    SELECT named.`id`, named.`item`, named.`nth`,
      min(named.`units`, max(named.`came_back` - walked.`so_far`, 0)),
      walked.`so_far` + min(named.`units`, max(named.`came_back` - walked.`so_far`, 0))
    FROM walked INNER JOIN named ON named.`item` = walked.`item` AND named.`nth` = walked.`nth` + 1
  )
  SELECT `id`, `for_back` FROM walked
) AS placed
WHERE placed.`id` = `order_refund_lines`.`id` AND placed.`for_back` > 0;
--> statement-breakpoint
UPDATE `order_refund_lines` SET `lowered_minor` = share.`amount`
FROM (
  SELECT cheaper.`id` AS `id`, max(cheaper.`given` - sum(cheaper.`back`) OVER (PARTITION BY cheaper.`refund_id`), 0) * cheaper.`cost`
    / max(sum(cheaper.`cost`) OVER (PARTITION BY cheaper.`refund_id`), 1) AS `amount`
  FROM (
    SELECT line.`id`, line.`refund_id`, refund.`amount_minor` AS `given`, (item.`line_subtotal_minor` - item.`discount_amount_minor` + CASE WHEN sold.`prices_include_tax` = 1 THEN 0 ELSE item.`tax_amount_minor` END) * line.`back_quantity` / item.`quantity` AS `back`,
      (item.`line_subtotal_minor` - item.`discount_amount_minor` + CASE WHEN sold.`prices_include_tax` = 1 THEN 0 ELSE item.`tax_amount_minor` END) * line.`quantity` / item.`quantity` - (item.`line_subtotal_minor` - item.`discount_amount_minor` + CASE WHEN sold.`prices_include_tax` = 1 THEN 0 ELSE item.`tax_amount_minor` END) * line.`back_quantity` / item.`quantity` AS `cost`
    FROM `order_refund_lines` AS line
    INNER JOIN `order_refunds` AS refund ON refund.`id` = line.`refund_id`
    INNER JOIN `order_items` AS item ON item.`id` = line.`order_item_id`
    INNER JOIN `orders` AS sold ON sold.`id` = line.`order_id`
    WHERE refund.`price_reduction` = 1
  ) AS cheaper
) AS share
WHERE share.`id` = `order_refund_lines`.`id`;
--> statement-breakpoint
ALTER TABLE `order_refund_lines` DROP COLUMN `unsent_quantity`;
--> statement-breakpoint
CREATE TRIGGER `order_refund_lines_update_blocked`
BEFORE UPDATE ON `order_refund_lines`
BEGIN
  SELECT RAISE(ABORT, 'refund lines are immutable');
END;
--> statement-breakpoint
CREATE TRIGGER `order_refund_lines_bounds_insert`
BEFORE INSERT ON `order_refund_lines`
WHEN NOT EXISTS (
  SELECT 1 FROM `order_items` AS item
  WHERE item.`id` = NEW.`order_item_id`
    AND NEW.`quantity` + (
      SELECT coalesce(sum(CASE WHEN refund.`price_reduction` = 1 THEN line.`back_quantity` ELSE line.`quantity` END), 0) FROM `order_refund_lines` AS line
      INNER JOIN `order_refunds` AS refund ON refund.`id` = line.`refund_id`
      WHERE line.`order_item_id` = NEW.`order_item_id` AND refund.`status` <> 'failed'
    ) <= item.`quantity`
)
BEGIN
  SELECT RAISE(ABORT, 'refund exceeds the line quantity');
END;
--> statement-breakpoint
CREATE TRIGGER `order_fulfillment_lines_bounds_insert`
BEFORE INSERT ON `order_fulfillment_lines`
WHEN NOT EXISTS (
  SELECT 1 FROM `order_items` AS oi, (
      SELECT coalesce(sum(CASE WHEN r.`price_reduction` = 1 THEN l.`back_quantity` ELSE l.`quantity` END), 0) AS `units`, coalesce(sum(l.`back_quantity`), 0) AS `for_back`
      FROM `order_refund_lines` AS l INNER JOIN `order_refunds` AS r ON r.`id` = l.`refund_id`
      WHERE l.`order_item_id` = NEW.`order_item_id` AND r.`status` <> 'failed'
    ) AS cancelled, (
      SELECT coalesce(sum(b.`received_quantity`), 0) AS `units` FROM `order_return_lines` AS b INNER JOIN `order_returns` AS ret ON ret.`id` = b.`return_id`
      WHERE b.`order_item_id` = NEW.`order_item_id` AND ret.`status` NOT IN ('cancelled', 'rejected')
    ) AS came_back
  WHERE oi.`id` = NEW.`order_item_id`
    AND oi.`fulfilled_quantity` + NEW.`quantity` + (
      SELECT coalesce(sum(w.`quantity`), 0) FROM `order_withheld_units` AS w WHERE w.`order_item_id` = NEW.`order_item_id`
    ) + cancelled.`units` - min(cancelled.`for_back`, came_back.`units`) <= oi.`quantity`
)
BEGIN
  SELECT RAISE(ABORT, 'fulfilment exceeds the unfulfilled line quantity');
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (273, '0273_price_reductions_are_sent', '2aa37e079885d4975988e80ab523993f57fea6d92ebed18dc05ab601471b114b');
