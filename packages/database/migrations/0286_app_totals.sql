-- What an app's records add up to, kept with every write: each record says what it adds (`totals_json`), and three triggers
-- move `object_totals` by the difference, whoever writes the record; a row no record is behind goes. A deleted type takes
-- both along by its cascade, so its records then move nothing. `object_types.build_json` says what the maintenance drain still
-- fills; a public type's filtered reads leave such an index out, so its trigger sees the column.
-- `object_types.slots_json` names each index column by the index it holds; the types there are hold theirs in the declared places.
-- rewrites object_types: one row a type, at most 100 a store
CREATE TABLE `object_totals` (
	`type_id` text NOT NULL,
	`total` text NOT NULL,
	`key` text NOT NULL,
	`by_json` text NOT NULL,
	`n` integer NOT NULL,
	`s1` integer NOT NULL,
	`s2` integer NOT NULL,
	`s3` integer NOT NULL,
	`s4` integer NOT NULL,
	PRIMARY KEY(`type_id`, `total`, `key`),
	FOREIGN KEY (`type_id`) REFERENCES `object_types`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "object_totals_s1_exact" CHECK("object_totals"."s1" BETWEEN -9000000000000000000 AND 9000000000000000000),
	CONSTRAINT "object_totals_s2_exact" CHECK("object_totals"."s2" BETWEEN -9000000000000000000 AND 9000000000000000000),
	CONSTRAINT "object_totals_s3_exact" CHECK("object_totals"."s3" BETWEEN -9000000000000000000 AND 9000000000000000000),
	CONSTRAINT "object_totals_s4_exact" CHECK("object_totals"."s4" BETWEEN -9000000000000000000 AND 9000000000000000000)
);
--> statement-breakpoint
ALTER TABLE `object_records` ADD `totals_json` text;
--> statement-breakpoint
ALTER TABLE `object_types` ADD `totals_json` text;
--> statement-breakpoint
ALTER TABLE `object_types` ADD `build_json` text;
--> statement-breakpoint
ALTER TABLE `object_types` ADD `slots_json` text DEFAULT '{}' NOT NULL;
--> statement-breakpoint
CREATE INDEX `object_types_building` ON `object_types` (`id`) WHERE "object_types"."build_json" IS NOT NULL;
--> statement-breakpoint
UPDATE `object_types` SET `slots_json` = '{' || (SELECT group_concat(held.slot, ',') FROM (SELECT 0 + CAST(entry.key AS INTEGER) AS place, '"k' || (CAST(entry.key AS INTEGER) + 1) || '":"' || CASE WHEN entry.type = 'array' THEN (SELECT group_concat(part.value, '+') FROM json_each(entry.value) AS part) ELSE entry.value END || '"' AS slot FROM json_each(`object_types`.`indexes_json`) AS entry UNION ALL SELECT 10 + CAST(entry.key AS INTEGER) AS place, '"u' || (CAST(entry.key AS INTEGER) + 1) || '":"' || CASE WHEN entry.type = 'array' THEN (SELECT group_concat(part.value, '+') FROM json_each(entry.value) AS part) ELSE entry.value END || '"' AS slot FROM json_each(`object_types`.`unique_json`) AS entry ORDER BY place) AS held) || '}'
WHERE `indexes_json` <> '[]' OR `unique_json` <> '[]';
--> statement-breakpoint
CREATE TRIGGER `object_records_totals_insert` AFTER INSERT ON `object_records`
WHEN NEW.`totals_json` IS NOT NULL
BEGIN
  INSERT INTO `object_totals` (`type_id`, `total`, `key`, `by_json`, `n`, `s1`, `s2`, `s3`, `s4`)
  SELECT NEW.`type_id`, amounts.total, amounts.key, amounts.by_json, amounts.n, amounts.s1, amounts.s2, amounts.s3, amounts.s4 FROM (
    SELECT json_extract(entry.value, '$.t') AS total, json_extract(entry.value, '$.k') AS key, json_extract(entry.value, '$.by') AS by_json, 1 AS n, CAST(json_extract(entry.value, '$.s1') AS INTEGER) AS s1, CAST(json_extract(entry.value, '$.s2') AS INTEGER) AS s2, CAST(json_extract(entry.value, '$.s3') AS INTEGER) AS s3, CAST(json_extract(entry.value, '$.s4') AS INTEGER) AS s4
    FROM json_each(NEW.`totals_json`) AS entry
  ) AS amounts WHERE 1 = 1
  ON CONFLICT (`type_id`, `total`, `key`) DO UPDATE SET `n` = `object_totals`.`n` + excluded.`n`, `s1` = `object_totals`.`s1` + excluded.`s1`, `s2` = `object_totals`.`s2` + excluded.`s2`, `s3` = `object_totals`.`s3` + excluded.`s3`, `s4` = `object_totals`.`s4` + excluded.`s4`;
END;
--> statement-breakpoint
CREATE TRIGGER `object_records_totals_update` AFTER UPDATE OF `totals_json` ON `object_records`
WHEN OLD.`totals_json` IS NOT NEW.`totals_json`
BEGIN
  INSERT INTO `object_totals` (`type_id`, `total`, `key`, `by_json`, `n`, `s1`, `s2`, `s3`, `s4`)
  SELECT NEW.`type_id`, amounts.total, amounts.key, min(amounts.by_json), sum(amounts.n), sum(amounts.s1), sum(amounts.s2), sum(amounts.s3), sum(amounts.s4) FROM (
    SELECT json_extract(entry.value, '$.t') AS total, json_extract(entry.value, '$.k') AS key, json_extract(entry.value, '$.by') AS by_json, -1 AS n, -CAST(json_extract(entry.value, '$.s1') AS INTEGER) AS s1, -CAST(json_extract(entry.value, '$.s2') AS INTEGER) AS s2, -CAST(json_extract(entry.value, '$.s3') AS INTEGER) AS s3, -CAST(json_extract(entry.value, '$.s4') AS INTEGER) AS s4
    FROM json_each(coalesce(OLD.`totals_json`, '[]')) AS entry
    UNION ALL SELECT json_extract(entry.value, '$.t') AS total, json_extract(entry.value, '$.k') AS key, json_extract(entry.value, '$.by') AS by_json, 1 AS n, CAST(json_extract(entry.value, '$.s1') AS INTEGER) AS s1, CAST(json_extract(entry.value, '$.s2') AS INTEGER) AS s2, CAST(json_extract(entry.value, '$.s3') AS INTEGER) AS s3, CAST(json_extract(entry.value, '$.s4') AS INTEGER) AS s4
    FROM json_each(coalesce(NEW.`totals_json`, '[]')) AS entry
  ) AS amounts
  GROUP BY amounts.total, amounts.key
  HAVING sum(amounts.n) <> 0 OR sum(amounts.s1) <> 0 OR sum(amounts.s2) <> 0 OR sum(amounts.s3) <> 0 OR sum(amounts.s4) <> 0
  ON CONFLICT (`type_id`, `total`, `key`) DO UPDATE SET `n` = `object_totals`.`n` + excluded.`n`, `s1` = `object_totals`.`s1` + excluded.`s1`, `s2` = `object_totals`.`s2` + excluded.`s2`, `s3` = `object_totals`.`s3` + excluded.`s3`, `s4` = `object_totals`.`s4` + excluded.`s4`;
END;
--> statement-breakpoint
CREATE TRIGGER `object_records_totals_delete` AFTER DELETE ON `object_records`
WHEN OLD.`totals_json` IS NOT NULL AND EXISTS (SELECT 1 FROM `object_types` WHERE `id` = OLD.`type_id`)
BEGIN
  INSERT INTO `object_totals` (`type_id`, `total`, `key`, `by_json`, `n`, `s1`, `s2`, `s3`, `s4`)
  SELECT OLD.`type_id`, amounts.total, amounts.key, amounts.by_json, amounts.n, amounts.s1, amounts.s2, amounts.s3, amounts.s4 FROM (
    SELECT json_extract(entry.value, '$.t') AS total, json_extract(entry.value, '$.k') AS key, json_extract(entry.value, '$.by') AS by_json, -1 AS n, -CAST(json_extract(entry.value, '$.s1') AS INTEGER) AS s1, -CAST(json_extract(entry.value, '$.s2') AS INTEGER) AS s2, -CAST(json_extract(entry.value, '$.s3') AS INTEGER) AS s3, -CAST(json_extract(entry.value, '$.s4') AS INTEGER) AS s4
    FROM json_each(OLD.`totals_json`) AS entry
  ) AS amounts WHERE 1 = 1
  ON CONFLICT (`type_id`, `total`, `key`) DO UPDATE SET `n` = `object_totals`.`n` + excluded.`n`, `s1` = `object_totals`.`s1` + excluded.`s1`, `s2` = `object_totals`.`s2` + excluded.`s2`, `s3` = `object_totals`.`s3` + excluded.`s3`, `s4` = `object_totals`.`s4` + excluded.`s4`;
END;
--> statement-breakpoint
CREATE TRIGGER `object_totals_empty` AFTER UPDATE OF `n` ON `object_totals`
WHEN NEW.`n` = 0
BEGIN
  DELETE FROM `object_totals` WHERE `type_id` = NEW.`type_id` AND `total` = NEW.`total` AND `key` = NEW.`key`;
END;
--> statement-breakpoint
DROP TRIGGER `cdep_object_types_upd`;
--> statement-breakpoint
CREATE TRIGGER `cdep_object_types_upd` AFTER UPDATE ON `object_types`
WHEN (OLD.`id` IS NOT NEW.`id` OR OLD.`namespace` IS NOT NEW.`namespace` OR OLD.`type` IS NOT NEW.`type` OR OLD.`name` IS NOT NEW.`name` OR OLD.`description` IS NOT NEW.`description` OR OLD.`fields_json` IS NOT NEW.`fields_json` OR OLD.`indexes_json` IS NOT NEW.`indexes_json` OR OLD.`display_field` IS NOT NEW.`display_field` OR OLD.`storefront` IS NOT NEW.`storefront` OR OLD.`handle` IS NOT NEW.`handle` OR OLD.`slots_json` IS NOT NEW.`slots_json` OR OLD.`build_json` IS NOT NEW.`build_json`)
  AND NEW.`storefront` = 1
BEGIN
  INSERT INTO `cache_dep` (`dep`, `seq`)
  SELECT key_rows.dep, COALESCE((SELECT `seq` FROM `cache_clock` WHERE `id` = 1), 0) + 1 FROM (SELECT key_list.value AS dep FROM json_each(json_array('obj:' || NEW.`id`, 'obj:' || NEW.`id` || ':type', 't:object_types')) AS key_list) AS key_rows
  WHERE key_rows.dep IS NOT NULL AND COALESCE((SELECT `coarse` FROM `cache_clock` WHERE `id` = 1), 0) = 0
  UNION ALL SELECT 'store', COALESCE((SELECT `seq` FROM `cache_clock` WHERE `id` = 1), 0) + 1 WHERE COALESCE((SELECT `coarse` FROM `cache_clock` WHERE `id` = 1), 0) = 1
  ON CONFLICT (`dep`) DO UPDATE SET `seq` = excluded.`seq`;
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (286, '0286_app_totals', '87f854b8396b152d83c04bee37565b2c5f43738329c1222f9afae93fd0cb26e8');
