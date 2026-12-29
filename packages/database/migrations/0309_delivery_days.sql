-- How many calendar days after the order a delivery method takes: `to` at the latest, `from` at the earliest.
-- Null `to`: nothing is promised. The cache trigger sees both columns.
ALTER TABLE `shipping_methods` ADD `delivery_days_from` integer;
--> statement-breakpoint
ALTER TABLE `shipping_methods` ADD `delivery_days_to` integer;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `cdep_shipping_methods_upd`;
--> statement-breakpoint
CREATE TRIGGER `cdep_shipping_methods_upd` AFTER UPDATE ON `shipping_methods`
WHEN (OLD.`id` IS NOT NEW.`id` OR OLD.`name` IS NOT NEW.`name` OR OLD.`fee_minor` IS NOT NEW.`fee_minor` OR OLD.`rate_source` IS NOT NEW.`rate_source` OR OLD.`rate_service` IS NOT NEW.`rate_service` OR OLD.`fallback_fee_minor` IS NOT NEW.`fallback_fee_minor` OR OLD.`description` IS NOT NEW.`description` OR OLD.`is_active` IS NOT NEW.`is_active` OR OLD.`sort_order` IS NOT NEW.`sort_order` OR OLD.`created_at` IS NOT NEW.`created_at` OR OLD.`deleted_at` IS NOT NEW.`deleted_at` OR OLD.`zone_id` IS NOT NEW.`zone_id` OR OLD.`free_over_minor` IS NOT NEW.`free_over_minor` OR OLD.`pickup_address` IS NOT NEW.`pickup_address` OR OLD.`pickup_hours` IS NOT NEW.`pickup_hours` OR OLD.`delivery_days_from` IS NOT NEW.`delivery_days_from` OR OLD.`delivery_days_to` IS NOT NEW.`delivery_days_to` OR OLD.`kind` IS NOT NEW.`kind`)
BEGIN
  INSERT INTO `cache_dep` (`dep`, `seq`)
  SELECT key_rows.dep, COALESCE((SELECT `seq` FROM `cache_clock` WHERE `id` = 1), 0) + 1 FROM (SELECT key_list.value AS dep FROM json_each(json_array('ship', 't:shipping_methods')) AS key_list) AS key_rows
  WHERE key_rows.dep IS NOT NULL AND COALESCE((SELECT `coarse` FROM `cache_clock` WHERE `id` = 1), 0) = 0
  UNION ALL SELECT 'store', COALESCE((SELECT `seq` FROM `cache_clock` WHERE `id` = 1), 0) + 1 WHERE COALESCE((SELECT `coarse` FROM `cache_clock` WHERE `id` = 1), 0) = 1
  ON CONFLICT (`dep`) DO UPDATE SET `seq` = excluded.`seq`;
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (309, '0309_delivery_days', '9365af7d14bb380f8ed91ae1381ad8df03772c0fca1601d24dab967db41902b6');
