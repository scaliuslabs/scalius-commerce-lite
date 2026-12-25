-- What a custom script is for, as the merchant says: necessary, analytics or
-- marketing. The storefront holds the script until the buyer allows that
-- category. Existing custom scripts start without an answer and wait as
-- marketing; the dashboard asks about each. The cache trigger sees the column.
ALTER TABLE `analytics` ADD `consent_type` text CONSTRAINT `analytics_consent_type_check` CHECK (`consent_type` IS NULL OR `consent_type` IN ('necessary', 'analytics', 'marketing'));
--> statement-breakpoint
DROP TRIGGER IF EXISTS `cdep_analytics_upd`;
--> statement-breakpoint
CREATE TRIGGER `cdep_analytics_upd` AFTER UPDATE ON `analytics`
WHEN (OLD.`id` IS NOT NEW.`id` OR OLD.`name` IS NOT NEW.`name` OR OLD.`type` IS NOT NEW.`type` OR OLD.`is_active` IS NOT NEW.`is_active` OR OLD.`use_partytown` IS NOT NEW.`use_partytown` OR OLD.`config` IS NOT NEW.`config` OR OLD.`location` IS NOT NEW.`location` OR OLD.`created_at` IS NOT NEW.`created_at` OR OLD.`deleted_at` IS NOT NEW.`deleted_at` OR OLD.`consent_type` IS NOT NEW.`consent_type`)
BEGIN
  INSERT INTO `cache_dep` (`dep`, `seq`)
  SELECT key_rows.dep, COALESCE((SELECT `seq` FROM `cache_clock` WHERE `id` = 1), 0) + 1 FROM (SELECT key_list.value AS dep FROM json_each(json_array('an', 't:analytics')) AS key_list) AS key_rows
  WHERE key_rows.dep IS NOT NULL AND COALESCE((SELECT `coarse` FROM `cache_clock` WHERE `id` = 1), 0) = 0
  UNION ALL SELECT 'store', COALESCE((SELECT `seq` FROM `cache_clock` WHERE `id` = 1), 0) + 1 WHERE COALESCE((SELECT `coarse` FROM `cache_clock` WHERE `id` = 1), 0) = 1
  ON CONFLICT (`dep`) DO UPDATE SET `seq` = excluded.`seq`;
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (273, '0273_script_consent_type', '0d759853f8d42d2fc60efe26320535d7ae2b82ed545a15d9aca6b8831dbe03d8');
