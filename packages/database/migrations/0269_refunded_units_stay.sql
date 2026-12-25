-- A unit whose money went back never leaves the store. The bound of a hand-over counted what was handed
-- over and not what was refunded: an order of two with one refunded was still booked and sent as two.
-- `unsent_quantity` says how many of the units a refund names had not left when it was made (units already
-- back come first), so a unit refunded before it left is told from one refunded after: only the second
-- settles goods that come back. A line now hands over at most what is left: ordered, less handed over,
-- less the refunded units still in the store, less the units a gift-card settlement withheld
-- (packages/core order-kernel/units-left.ts reads the same number).
-- rewrites order_refund_lines: only lines of refunds that named an item not handed over whole, bounded by the store's part-sent or unsent orders with a refund
ALTER TABLE `order_refund_lines` ADD `unsent_quantity` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
DROP TRIGGER `order_refund_lines_update_blocked`;
--> statement-breakpoint
UPDATE `order_refund_lines` SET `unsent_quantity` = placed.`unsent`
FROM (
  SELECT named.`id` AS `id`,
    min(named.`through`, named.`back` + item.`quantity` - item.`fulfilled_quantity`) - max(named.`through` - named.`quantity`, named.`back`) AS `unsent`
  FROM (
    SELECT line.`id`, line.`order_item_id`, line.`quantity`,
      sum(line.`quantity`) OVER (PARTITION BY line.`order_item_id` ORDER BY refund.`created_at`, refund.`id`) AS `through`,
      (
        SELECT coalesce(sum(received.`received_quantity`), 0) FROM `order_return_lines` AS received
        INNER JOIN `order_returns` AS ret ON ret.`id` = received.`return_id`
        WHERE received.`order_item_id` = line.`order_item_id` AND ret.`status` NOT IN ('cancelled', 'rejected')
      ) AS `back`
    FROM `order_refund_lines` AS line
    INNER JOIN `order_refunds` AS refund ON refund.`id` = line.`refund_id`
    WHERE refund.`status` <> 'failed'
  ) AS named
  INNER JOIN `order_items` AS item ON item.`id` = named.`order_item_id`
  WHERE item.`fulfilled_quantity` < item.`quantity`
) AS placed
WHERE placed.`id` = `order_refund_lines`.`id` AND placed.`unsent` > 0;
--> statement-breakpoint
CREATE TRIGGER `order_refund_lines_update_blocked`
BEFORE UPDATE ON `order_refund_lines`
BEGIN
  SELECT RAISE(ABORT, 'refund lines are immutable');
END;
--> statement-breakpoint
DROP TRIGGER `order_fulfillment_lines_bounds_insert`;
--> statement-breakpoint
CREATE TRIGGER `order_fulfillment_lines_bounds_insert`
BEFORE INSERT ON `order_fulfillment_lines`
WHEN NOT EXISTS (
  SELECT 1 FROM `order_items` AS oi
  WHERE oi.`id` = NEW.`order_item_id`
    AND oi.`fulfilled_quantity` + NEW.`quantity` + (
      SELECT coalesce(sum(w.`quantity`), 0) FROM `order_withheld_units` AS w WHERE w.`order_item_id` = NEW.`order_item_id`
    ) + (
      SELECT coalesce(sum(rl.`unsent_quantity`), 0) + max(coalesce(sum(rl.`quantity` - rl.`unsent_quantity`), 0) - oi.`fulfilled_quantity`, 0)
      FROM `order_refund_lines` AS rl INNER JOIN `order_refunds` AS r ON r.`id` = rl.`refund_id`
      WHERE rl.`order_item_id` = NEW.`order_item_id` AND r.`status` <> 'failed'
    ) <= oi.`quantity`
)
BEGIN
  SELECT RAISE(ABORT, 'fulfilment exceeds the unfulfilled line quantity');
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (269, '0269_refunded_units_stay', 'bca6b50aaa533c867214e7a5db4189e4af683a55e5ab9d2cc9ae77f5bca0c950');
