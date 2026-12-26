-- A courier's word puts nothing on sale any more: a parcel comes back, and its units with it, once staff have it.
-- `picked_up_at` says the courier has it (the hand-over cannot: a booking records that before anybody picks the
-- parcel up), `returning_at` that it is on its way back.
-- A parcel also had one hand-over for good, voided or not, so a booking cancelled too late and carried after all
-- could not hand its units over again. Units a courier has are out whatever was refunded: a hand-over made again
-- takes what the same parcel carried, and only one made first is bound by what is left to send.
-- What an order earned is read beside its parcels' charges, and apps follow orders by `updated_at`: whatever changes
-- a parcel's charge, or whether the parcel counts (one called off does not, nor a booking the courier refused), moves
-- its order in the same write, whoever writes it.
-- rewrites delivery_shipments: no row, and no index entry until a parcel comes back
-- rewrites order_fulfillments: two index entries per parcel the store ever handed over, no row
ALTER TABLE `delivery_shipments` ADD `picked_up_at` integer;
--> statement-breakpoint
ALTER TABLE `delivery_shipments` ADD `returning_at` integer;
--> statement-breakpoint
CREATE INDEX `delivery_shipments_returning_idx` ON `delivery_shipments` (`returning_at`) WHERE "delivery_shipments"."returning_at" IS NOT NULL;
--> statement-breakpoint
DROP INDEX `order_fulfillments_shipment_unique`;
--> statement-breakpoint
CREATE UNIQUE INDEX `order_fulfillments_shipment_active_unique` ON `order_fulfillments` (`shipment_id`) WHERE "order_fulfillments"."shipment_id" IS NOT NULL AND "order_fulfillments"."status" = 'active';
--> statement-breakpoint
CREATE INDEX `order_fulfillments_shipment_idx` ON `order_fulfillments` (`shipment_id`) WHERE "order_fulfillments"."shipment_id" IS NOT NULL;
--> statement-breakpoint
DROP TRIGGER `order_fulfillment_lines_bounds_insert`;
--> statement-breakpoint
CREATE TRIGGER `order_fulfillment_lines_bounds_insert`
BEFORE INSERT ON `order_fulfillment_lines`
WHEN NOT EXISTS (
  SELECT 1 FROM `order_items` AS oi
  WHERE oi.`id` = NEW.`order_item_id`
    AND oi.`fulfilled_quantity` + NEW.`quantity` <= oi.`quantity`
    AND (EXISTS (
      SELECT 1 FROM `order_fulfillments` AS handed INNER JOIN `order_fulfillments` AS earlier ON earlier.`shipment_id` = handed.`shipment_id` AND earlier.`status` = 'voided'
      INNER JOIN `order_fulfillment_lines` AS carried ON carried.`fulfillment_id` = earlier.`id` AND carried.`order_item_id` = NEW.`order_item_id` AND carried.`quantity` >= NEW.`quantity`
      WHERE handed.`id` = NEW.`fulfillment_id`
    ) OR oi.`fulfilled_quantity` + NEW.`quantity` + (
      SELECT coalesce(sum(w.`quantity`), 0) FROM `order_withheld_units` AS w WHERE w.`order_item_id` = NEW.`order_item_id`
    ) + (
      SELECT coalesce(sum(CASE WHEN r.`price_reduction` = 1 AND (SELECT sold.`payment_status` FROM `orders` AS sold WHERE sold.`id` = oi.`order_id`) <> 'refunded' THEN l.`back_quantity` ELSE l.`quantity` END), 0) FROM `order_refund_lines` AS l INNER JOIN `order_refunds` AS r ON r.`id` = l.`refund_id`
      WHERE l.`order_item_id` = NEW.`order_item_id` AND r.`status` <> 'failed'
    ) - min((
      SELECT coalesce(sum(l.`back_quantity`), 0) FROM `order_refund_lines` AS l INNER JOIN `order_refunds` AS r ON r.`id` = l.`refund_id`
      WHERE l.`order_item_id` = NEW.`order_item_id` AND r.`status` <> 'failed'
    ), (
      SELECT coalesce(sum(b.`received_quantity`), 0) FROM `order_return_lines` AS b INNER JOIN `order_returns` AS ret ON ret.`id` = b.`return_id`
      WHERE b.`order_item_id` = NEW.`order_item_id` AND ret.`status` NOT IN ('cancelled', 'rejected')
    )) <= oi.`quantity`)
)
BEGIN
  SELECT RAISE(ABORT, 'fulfilment exceeds the unfulfilled line quantity');
END;
--> statement-breakpoint
CREATE TRIGGER `delivery_shipments_cost_moves_order`
AFTER UPDATE OF `status`, `external_id`, `courier_charge_minor` ON `delivery_shipments`
WHEN (NEW.`status` <> 'cancelled' AND NOT (NEW.`status` = 'failed' AND NEW.`external_id` IS NULL)) <> (OLD.`status` <> 'cancelled' AND NOT (OLD.`status` = 'failed' AND OLD.`external_id` IS NULL))
  OR (NEW.`courier_charge_minor` IS NOT OLD.`courier_charge_minor` AND (NEW.`status` <> 'cancelled' AND NOT (NEW.`status` = 'failed' AND NEW.`external_id` IS NULL)))
BEGIN
  UPDATE `orders` SET `updated_at` = unixepoch() WHERE `id` = NEW.`order_id` AND `updated_at` < unixepoch();
END;
--> statement-breakpoint
CREATE TRIGGER `delivery_shipments_gone_moves_order`
AFTER DELETE ON `delivery_shipments`
WHEN (OLD.`status` <> 'cancelled' AND NOT (OLD.`status` = 'failed' AND OLD.`external_id` IS NULL))
BEGIN
  UPDATE `orders` SET `updated_at` = unixepoch() WHERE `id` = OLD.`order_id` AND `updated_at` < unixepoch();
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (289, '0289_parcels_come_back', 'b3084104cfc4691c43fe65fd643ff3f6e466bccb198ba6615d8c071e1f530235');
