-- A kit is sold out while one of its items is digital with nothing to deliver, so a write of an item's fulfilment
-- kind queues the kit's refresh, as a write of its stock does (0224): before, cards and pages kept selling the kit.
-- The item's product decides too, so a SKU that changes product queues it as well.
-- Kits made wrong before this are refreshed once, whichever way the item went: each SKU a kit holds is queued.
-- rewrites system_kv: one row per SKU that is an item of a kit, none in a store without kits
DROP TRIGGER `product_variants_kit_items_queue`;
--> statement-breakpoint
CREATE TRIGGER `product_variants_kit_items_queue`
AFTER UPDATE OF `stock`, `reserved_stock`, `track_inventory`, `deleted_at`, `stock_version`, `fulfillment_kind`, `product_id` ON `product_variants`
WHEN (OLD.`stock` IS NOT NEW.`stock` OR OLD.`reserved_stock` IS NOT NEW.`reserved_stock` OR OLD.`track_inventory` IS NOT NEW.`track_inventory`
    OR OLD.`deleted_at` IS NOT NEW.`deleted_at` OR OLD.`stock_version` IS NOT NEW.`stock_version`
    OR OLD.`fulfillment_kind` IS NOT NEW.`fulfillment_kind` OR OLD.`product_id` IS NOT NEW.`product_id`)
  AND EXISTS (SELECT 1 FROM `variant_components` AS queued_part WHERE queued_part.`component_variant_id` = NEW.`id`)
BEGIN
  INSERT INTO `system_kv` (`key`, `value`) VALUES ('catalog:kit-items:' || NEW.`id`, '1|')
  ON CONFLICT (`key`) DO UPDATE SET `value` = (CAST(substr(`system_kv`.`value`, 1, instr(`system_kv`.`value`, '|') - 1) AS INTEGER) + 1) || '|';
END;
--> statement-breakpoint
INSERT INTO `system_kv` (`key`, `value`)
SELECT DISTINCT 'catalog:kit-items:' || `component_variant_id`, '1|' FROM `variant_components` WHERE true
ON CONFLICT (`key`) DO UPDATE SET `value` = (CAST(substr(`system_kv`.`value`, 1, instr(`system_kv`.`value`, '|') - 1) AS INTEGER) + 1) || '|';
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (285, '0285_kit_item_fulfillment_queue', '4453536e380d60b3b490cbcd53819b4adcd0387bd6139e035675f2860a00fd8e');
