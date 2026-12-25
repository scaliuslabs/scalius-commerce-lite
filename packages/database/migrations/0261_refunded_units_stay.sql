-- A unit whose money went back never leaves the store. The bound of a hand-over counted what was
-- handed over and not what was refunded: an order of two with one refunded was still booked and
-- sent as two. A line now takes at most what is left to send: ordered, less handed over, less the
-- units refunds name that did not come back, less the units a gift-card settlement withheld
-- (packages/core order-kernel/units-left.ts reads the same number).
-- No repair: what already left is what the ledger says.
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
      SELECT (CASE WHEN kept.`units` > 0 THEN kept.`units` ELSE 0 END) FROM (SELECT (
        SELECT coalesce(sum(rl.`quantity`), 0) FROM `order_refund_lines` AS rl
        INNER JOIN `order_refunds` AS r ON r.`id` = rl.`refund_id`
        WHERE rl.`order_item_id` = NEW.`order_item_id` AND r.`status` <> 'failed'
      ) - (
        SELECT coalesce(sum(back.`received_quantity`), 0) FROM `order_return_lines` AS back
        INNER JOIN `order_returns` AS ret ON ret.`id` = back.`return_id`
        WHERE back.`order_item_id` = NEW.`order_item_id` AND ret.`status` NOT IN ('cancelled', 'rejected')
      ) AS `units`) AS kept
    ) <= oi.`quantity`
)
BEGIN
  SELECT RAISE(ABORT, 'fulfilment exceeds the unfulfilled line quantity');
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (261, '0261_refunded_units_stay', '4d7b067095608680956ce6555a1bf02a8900d954b8473afc869266a21f097b83');
