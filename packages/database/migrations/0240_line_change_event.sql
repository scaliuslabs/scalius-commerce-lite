-- An order's lines changed and its total did not (another size at the same price): no column
-- the `order.updated` trigger watches moved, so apps and webhooks heard nothing.
CREATE TRIGGER `evt_order_amendments_created` AFTER INSERT ON `order_amendments`
WHEN json_extract(NEW.`before_snapshot`, '$.order.totalAmountMinor') = json_extract(NEW.`after_snapshot`, '$.order.totalAmountMinor') AND EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'order.*', 'order.updated'))
BEGIN
  INSERT INTO `event_outbox` (`id`, `topic`, `resource_type`, `resource_id`, `data`) VALUES ('evt_' || CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) || lower(hex(randomblob(6))), 'order.updated', 'order', NEW.`order_id`, json_object('orderId', NEW.`order_id`, 'previousStatus', (SELECT `status` FROM `orders` WHERE `id` = NEW.`order_id`), 'status', (SELECT `status` FROM `orders` WHERE `id` = NEW.`order_id`), 'previousPaymentStatus', (SELECT `payment_status` FROM `orders` WHERE `id` = NEW.`order_id`), 'paymentStatus', (SELECT `payment_status` FROM `orders` WHERE `id` = NEW.`order_id`), 'previousFulfillmentStatus', (SELECT `fulfillment_status` FROM `orders` WHERE `id` = NEW.`order_id`), 'fulfillmentStatus', (SELECT `fulfillment_status` FROM `orders` WHERE `id` = NEW.`order_id`)));
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (240, '0240_line_change_event', '043940c4d0e51e770e52eee3b633c8d52a86ce91bdd08b41709eb05860c1dced');
