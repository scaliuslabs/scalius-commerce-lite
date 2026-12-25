-- A tax rate can have four decimals of a percent (Quebec's 9.975%, New York City's 8.875%):
-- the hundredths of a basis point stand beside the whole ones. Every stored rate keeps
-- its value. The cache rule of a changed rate names the new column.
ALTER TABLE `tax_rates` ADD `rate_bps_hundredths` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `cdep_tax_rates_upd`;
--> statement-breakpoint
CREATE TRIGGER `cdep_tax_rates_upd` AFTER UPDATE ON `tax_rates`
WHEN (OLD.`id` IS NOT NEW.`id` OR OLD.`tax_class_id` IS NOT NEW.`tax_class_id` OR OLD.`tax_region_id` IS NOT NEW.`tax_region_id` OR OLD.`name` IS NOT NEW.`name` OR OLD.`rate_bps` IS NOT NEW.`rate_bps` OR OLD.`rate_bps_hundredths` IS NOT NEW.`rate_bps_hundredths` OR OLD.`priority` IS NOT NEW.`priority` OR OLD.`is_compound` IS NOT NEW.`is_compound` OR OLD.`combinable` IS NOT NEW.`combinable` OR OLD.`is_active` IS NOT NEW.`is_active` OR OLD.`created_at` IS NOT NEW.`created_at`)
BEGIN
  INSERT INTO `cache_dep` (`dep`, `seq`)
  SELECT key_rows.dep, COALESCE((SELECT `seq` FROM `cache_clock` WHERE `id` = 1), 0) + 1 FROM (SELECT key_list.value AS dep FROM json_each(json_array('tax', 't:tax_rates')) AS key_list) AS key_rows
  WHERE key_rows.dep IS NOT NULL AND COALESCE((SELECT `coarse` FROM `cache_clock` WHERE `id` = 1), 0) = 0
  UNION ALL SELECT 'store', COALESCE((SELECT `seq` FROM `cache_clock` WHERE `id` = 1), 0) + 1 WHERE COALESCE((SELECT `coarse` FROM `cache_clock` WHERE `id` = 1), 0) = 1
  ON CONFLICT (`dep`) DO UPDATE SET `seq` = excluded.`seq`;
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (242, '0242_tax_rate_decimals', '51b69c8425d06d46cebf8cb9bf73acabc86db37276774078e499f18779aa1932');
