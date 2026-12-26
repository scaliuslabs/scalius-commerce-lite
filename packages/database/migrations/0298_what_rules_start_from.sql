-- What an app's rule can start from: an order is delivered, a tag came or went, and what can still be sold moved.
-- `sellable_changes` holds one row a SKU however many orders moved it, and only while somebody listens; the drain
-- reads the number, tells it once and takes the row away. An order that finds the row writes it again (DO UPDATE): two
-- transactions at one row conflict, so one that commits beside the drain is never lost. What a trigger cannot know the
-- number before of (a product put on sale, units at a place some channel does not sell from) is noted with -2: told anyway. A store nobody listens in pays the comparison in the
-- trigger's WHEN and writes nothing. Orders get tags as customers have them.
CREATE TABLE `sellable_changes` (
	`variant_id` text PRIMARY KEY NOT NULL,
	`product_id` text NOT NULL,
	`before_units` integer NOT NULL,
	`units` integer,
	`sellable` integer,
	`state` text DEFAULT 'waiting' NOT NULL
);
--> statement-breakpoint
CREATE TABLE `order_tag_links` (
	`order_id` text NOT NULL,
	`tag` text NOT NULL,
	`created_at` integer DEFAULT (cast(strftime('%s','now') as int)) NOT NULL,
	PRIMARY KEY(`order_id`, `tag`),
	FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "order_tag_links_tag_shape" CHECK(length("order_tag_links"."tag") BETWEEN 1 AND 40 AND "order_tag_links"."tag" = trim("order_tag_links"."tag") AND "order_tag_links"."tag" = lower("order_tag_links"."tag") AND instr("order_tag_links"."tag", '  ') = 0 AND instr("order_tag_links"."tag", ',') = 0)
);
--> statement-breakpoint
CREATE INDEX `order_tag_links_tag_idx` ON `order_tag_links` (`tag`,`order_id`);
--> statement-breakpoint
CREATE TRIGGER `product_variants_sellable_moved`
AFTER UPDATE OF `stock`, `reserved_stock`, `track_inventory`, `fulfillment_kind`, `deleted_at` ON `product_variants`
WHEN ((CASE WHEN OLD.`deleted_at` IS NOT NULL THEN 0 WHEN OLD.`track_inventory` = 0 THEN -1 WHEN OLD.`stock` > OLD.`reserved_stock` THEN OLD.`stock` - OLD.`reserved_stock` ELSE 0 END) <> (CASE WHEN NEW.`deleted_at` IS NOT NULL THEN 0 WHEN NEW.`track_inventory` = 0 THEN -1 WHEN NEW.`stock` > NEW.`reserved_stock` THEN NEW.`stock` - NEW.`reserved_stock` ELSE 0 END) OR OLD.`fulfillment_kind` <> NEW.`fulfillment_kind`)
  AND EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'variant.*', 'variant.sellable_changed'))
BEGIN
  INSERT INTO `sellable_changes` (`variant_id`, `product_id`, `before_units`) VALUES (NEW.`id`, NEW.`product_id`, CASE WHEN 'digital' IN (OLD.`fulfillment_kind`, NEW.`fulfillment_kind`) THEN -2 ELSE (CASE WHEN OLD.`deleted_at` IS NOT NULL THEN 0 WHEN OLD.`track_inventory` = 0 THEN -1 WHEN OLD.`stock` > OLD.`reserved_stock` THEN OLD.`stock` - OLD.`reserved_stock` ELSE 0 END) END)
  ON CONFLICT (`variant_id`) DO UPDATE SET `product_id` = excluded.`product_id`;
END;
--> statement-breakpoint
CREATE TRIGGER `products_sellable_moved`
AFTER UPDATE OF `is_active`, `deleted_at`, `is_gift_card` ON `products`
WHEN (OLD.`is_active` IS NOT NEW.`is_active` OR (OLD.`deleted_at` IS NULL) <> (NEW.`deleted_at` IS NULL) OR OLD.`is_gift_card` IS NOT NEW.`is_gift_card`)
  AND EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'variant.*', 'variant.sellable_changed'))
BEGIN
  INSERT INTO `sellable_changes` (`variant_id`, `product_id`, `before_units`)
  SELECT `id`, `product_id`, -2 FROM `product_variants` WHERE `product_id` = NEW.`id` AND `deleted_at` IS NULL
  ON CONFLICT (`variant_id`) DO UPDATE SET `before_units` = -2;
END;
--> statement-breakpoint
CREATE TRIGGER `inventory_levels_sellable_added`
AFTER INSERT ON `inventory_levels`
WHEN NEW.`on_hand` <> 0
  AND (CASE WHEN EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'variant.*', 'variant.sellable_changed')) THEN EXISTS (SELECT 1 FROM sales_channels AS unlinked_channel WHERE NOT EXISTS (SELECT 1 FROM sales_channel_locations AS unlinked_link WHERE unlinked_link.channel_id = unlinked_channel.id AND unlinked_link.location_id = NEW.location_id)) ELSE 0 END)
BEGIN
  INSERT INTO `sellable_changes` (`variant_id`, `product_id`, `before_units`)
  SELECT `id`, `product_id`, -2 FROM `product_variants` WHERE `id` = NEW.`variant_id`
  ON CONFLICT (`variant_id`) DO UPDATE SET `before_units` = -2;
END;
--> statement-breakpoint
CREATE TRIGGER `inventory_levels_sellable_moved`
AFTER UPDATE OF `on_hand` ON `inventory_levels`
WHEN OLD.`on_hand` <> NEW.`on_hand`
  AND (CASE WHEN EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'variant.*', 'variant.sellable_changed')) THEN EXISTS (SELECT 1 FROM sales_channels AS unlinked_channel WHERE NOT EXISTS (SELECT 1 FROM sales_channel_locations AS unlinked_link WHERE unlinked_link.channel_id = unlinked_channel.id AND unlinked_link.location_id = NEW.location_id)) ELSE 0 END)
BEGIN
  INSERT INTO `sellable_changes` (`variant_id`, `product_id`, `before_units`)
  SELECT `id`, `product_id`, -2 FROM `product_variants` WHERE `id` = NEW.`variant_id`
  ON CONFLICT (`variant_id`) DO UPDATE SET `before_units` = -2;
END;
--> statement-breakpoint
CREATE TRIGGER `evt_orders_delivered` AFTER UPDATE ON `orders`
WHEN (NEW.`status` = 'delivered' AND OLD.`status` <> 'delivered') AND EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'order.*', 'order.delivered'))
BEGIN
  INSERT INTO `event_outbox` (`id`, `topic`, `resource_type`, `resource_id`, `data`) VALUES ('evt_' || CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) || lower(hex(randomblob(6))), 'order.delivered', 'order', NEW.`id`, json_object('orderId', NEW.`id`, 'previousStatus', OLD.`status`));
END;
--> statement-breakpoint
CREATE TRIGGER `evt_orders_delivered_insert` AFTER INSERT ON `orders`
WHEN NEW.`status` = 'delivered' AND EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'order.*', 'order.delivered'))
BEGIN
  INSERT INTO `event_outbox` (`id`, `topic`, `resource_type`, `resource_id`, `data`) VALUES ('evt_' || CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) || lower(hex(randomblob(6))), 'order.delivered', 'order', NEW.`id`, json_object('orderId', NEW.`id`, 'previousStatus', NULL));
END;
--> statement-breakpoint
CREATE TRIGGER `evt_order_tag_links_added` AFTER INSERT ON `order_tag_links`
WHEN EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'order.*', 'order.tags_changed'))
BEGIN
  INSERT INTO `event_outbox` (`id`, `topic`, `resource_type`, `resource_id`, `data`) VALUES ('evt_' || CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) || lower(hex(randomblob(6))), 'order.tags_changed', 'order', NEW.`order_id`, json_object('orderId', NEW.`order_id`, 'added', json_array(NEW.`tag`), 'removed', json_array()));
END;
--> statement-breakpoint
CREATE TRIGGER `evt_order_tag_links_removed` AFTER DELETE ON `order_tag_links`
WHEN (SELECT `customer_name` FROM `orders` WHERE `id` = OLD.`order_id`) <> '[erased]' AND EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'order.*', 'order.tags_changed'))
BEGIN
  INSERT INTO `event_outbox` (`id`, `topic`, `resource_type`, `resource_id`, `data`) VALUES ('evt_' || CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) || lower(hex(randomblob(6))), 'order.tags_changed', 'order', OLD.`order_id`, json_object('orderId', OLD.`order_id`, 'added', json_array(), 'removed', json_array(OLD.`tag`)));
END;
--> statement-breakpoint
CREATE TRIGGER `evt_customer_tag_links_added` AFTER INSERT ON `customer_tag_links`
WHEN EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'customer.*', 'customer.tags_changed'))
BEGIN
  INSERT INTO `event_outbox` (`id`, `topic`, `resource_type`, `resource_id`, `data`) VALUES ('evt_' || CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) || lower(hex(randomblob(6))), 'customer.tags_changed', 'customer', NEW.`customer_id`, json_object('customerId', NEW.`customer_id`, 'added', json_array(NEW.`tag`), 'removed', json_array()));
END;
--> statement-breakpoint
CREATE TRIGGER `evt_customer_tag_links_removed` AFTER DELETE ON `customer_tag_links`
WHEN ((SELECT `id` FROM `customers` WHERE `id` = OLD.`customer_id`) IS NOT NULL AND (SELECT `erased_at` FROM `customers` WHERE `id` = OLD.`customer_id`) IS NULL) AND EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'customer.*', 'customer.tags_changed'))
BEGIN
  INSERT INTO `event_outbox` (`id`, `topic`, `resource_type`, `resource_id`, `data`) VALUES ('evt_' || CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) || lower(hex(randomblob(6))), 'customer.tags_changed', 'customer', OLD.`customer_id`, json_object('customerId', OLD.`customer_id`, 'added', json_array(), 'removed', json_array(OLD.`tag`)));
END;
--> statement-breakpoint
CREATE TRIGGER `evt_sellable_changes_told` AFTER UPDATE ON `sellable_changes`
WHEN (NEW.`state` = 'told' AND OLD.`state` <> 'told') AND EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'variant.*', 'variant.sellable_changed'))
BEGIN
  INSERT INTO `event_outbox` (`id`, `topic`, `resource_type`, `resource_id`, `data`) VALUES ('evt_' || CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) || lower(hex(randomblob(6))), 'variant.sellable_changed', 'variant', NEW.`variant_id`, json_object('variantId', NEW.`variant_id`, 'productId', NEW.`product_id`, 'sellable', NEW.`sellable`));
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (298, '0298_what_rules_start_from', '6ea592275684359fe0f7e9eddd0379834b77a6b837f64a3db6138bd28fdb40e9');
