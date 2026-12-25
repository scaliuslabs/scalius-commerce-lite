-- An item's stock write queued its kits for a refresh (0224) however little it changed: a row written per item
-- of a kit in every order, and a refresh of its kits each minute it sold. It now queues them only when the write
-- moves what the item allows a kit that holds it: enough for one kit or not, above the kit's low-stock level or not
-- (the kit SKU's own level, else the store's). A kit's band is the least of its items' bands, so it moves only when
-- one of these does. Tracking, deletion and what the item is (0224 left out `fulfillment_kind`: a digital item with
-- nothing to deliver stops a kit) queue as they are. While a channel leaves out a location, every stock move still
-- queues: which units a channel sells is not on the SKU's row (as the cache rule `chstock` does). The first two
-- conditions keep any other write from paying for the rest.
DROP TRIGGER `product_variants_kit_items_queue`;
--> statement-breakpoint
CREATE TRIGGER `product_variants_kit_items_queue`
AFTER UPDATE OF `stock`, `reserved_stock`, `track_inventory`, `fulfillment_kind`, `deleted_at`, `stock_version` ON `product_variants`
WHEN (OLD.`stock` IS NOT NEW.`stock` OR OLD.`reserved_stock` IS NOT NEW.`reserved_stock` OR OLD.`track_inventory` IS NOT NEW.`track_inventory`
    OR OLD.`fulfillment_kind` IS NOT NEW.`fulfillment_kind` OR OLD.`deleted_at` IS NOT NEW.`deleted_at` OR OLD.`stock_version` IS NOT NEW.`stock_version`)
  AND EXISTS (SELECT 1 FROM `variant_components` AS held_part WHERE held_part.`component_variant_id` = NEW.`id`)
  AND (EXISTS (
  SELECT 1 FROM `variant_components` AS queued_part
  INNER JOIN `product_variants` AS queued_kit ON queued_kit.`id` = queued_part.`kit_variant_id`
  WHERE queued_part.`component_variant_id` = NEW.`id` AND (
    OLD.`track_inventory` IS NOT NEW.`track_inventory` OR OLD.`deleted_at` IS NOT NEW.`deleted_at` OR OLD.`fulfillment_kind` IS NOT NEW.`fulfillment_kind`
    OR (NEW.`track_inventory` <> 0 AND (
      (OLD.`stock` - OLD.`reserved_stock` >= queued_part.`quantity`) <> (NEW.`stock` - NEW.`reserved_stock` >= queued_part.`quantity`)
      OR (OLD.`stock` - OLD.`reserved_stock` >= queued_part.`quantity` * COALESCE(queued_kit.`low_stock_threshold`, (SELECT CAST(json_extract(`value`, '$.defaultLowStockThreshold') AS INTEGER) FROM `settings` WHERE `category` = 'inventory' AND `key` = 'document' AND json_valid(`value`)), 0) + queued_part.`quantity`)
        <> (NEW.`stock` - NEW.`reserved_stock` >= queued_part.`quantity` * COALESCE(queued_kit.`low_stock_threshold`, (SELECT CAST(json_extract(`value`, '$.defaultLowStockThreshold') AS INTEGER) FROM `settings` WHERE `category` = 'inventory' AND `key` = 'document' AND json_valid(`value`)), 0) + queued_part.`quantity`)
    ))
  )
) OR EXISTS (SELECT 1 FROM sales_channels AS partial_channel, inventory_locations AS partial_location WHERE NOT EXISTS (SELECT 1 FROM sales_channel_locations AS partial_link WHERE partial_link.channel_id = partial_channel.id AND partial_link.location_id = partial_location.id)))
BEGIN
  INSERT INTO `system_kv` (`key`, `value`) VALUES ('catalog:kit-items:' || NEW.`id`, '1|')
  ON CONFLICT (`key`) DO UPDATE SET `value` = (CAST(substr(`system_kv`.`value`, 1, instr(`system_kv`.`value`, '|') - 1) AS INTEGER) + 1) || '|';
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (285, '0285_kit_items_queue_by_band', 'be469e152a3c7922ffb1657ee4f8f90425fc47de003bb838a241717d5a5c4abc');
