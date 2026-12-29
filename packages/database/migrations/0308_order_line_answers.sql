-- What an order line's entries say now, once an app changed its own answer on it (a booking's date). What was sold
-- stays in `properties`, which its trigger keeps as it is; every reader takes the answers first. Null: as sold.
-- A changed answer is an `order.updated`: no column that event's own trigger watches moves.
ALTER TABLE `order_items` ADD `answers` text;
--> statement-breakpoint
CREATE TRIGGER `evt_order_items_answered` AFTER UPDATE ON `order_items`
WHEN (OLD.`answers` IS NOT NEW.`answers`) AND EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'order.*', 'order.updated'))
BEGIN
  INSERT INTO `event_outbox` (`id`, `topic`, `resource_type`, `resource_id`, `data`) VALUES ('evt_' || CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) || lower(hex(randomblob(6))), 'order.updated', 'order', NEW.`order_id`, json_object('orderId', NEW.`order_id`, 'previousStatus', (SELECT `status` FROM `orders` WHERE `id` = NEW.`order_id`), 'status', (SELECT `status` FROM `orders` WHERE `id` = NEW.`order_id`), 'previousPaymentStatus', (SELECT `payment_status` FROM `orders` WHERE `id` = NEW.`order_id`), 'paymentStatus', (SELECT `payment_status` FROM `orders` WHERE `id` = NEW.`order_id`), 'previousFulfillmentStatus', (SELECT `fulfillment_status` FROM `orders` WHERE `id` = NEW.`order_id`), 'fulfillmentStatus', (SELECT `fulfillment_status` FROM `orders` WHERE `id` = NEW.`order_id`)));
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (308, '0308_order_line_answers', '19a6c7bf6b704e07ab021d8f3600a8288b7f53923322dba8f48809494cebde5e');