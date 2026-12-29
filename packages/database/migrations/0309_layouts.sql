-- Layouts a single thing can use (the theme's `layouts`, or a ready-made one): a page or post names its own, and a
-- category names the one of the products below it, unless they or a nearer category name another. Products, categories,
-- collections and brands had a column for their own already. Few products name one: their index holds only those.
-- rewrites products: an index entry for each product that names a layout, usually none.
ALTER TABLE `categories` ADD `product_layout` text CONSTRAINT `categories_product_layout_shape` CHECK (`product_layout` IS NULL OR (length(`product_layout`) BETWEEN 1 AND 40 AND `product_layout` = lower(`product_layout`) AND `product_layout` NOT GLOB '*[^A-Za-z0-9_-]*' AND instr(`product_layout`, '_') = 0));
--> statement-breakpoint
ALTER TABLE `pages` ADD `layout` text CONSTRAINT `pages_layout_shape` CHECK (`layout` IS NULL OR (length(`layout`) BETWEEN 1 AND 40 AND `layout` = lower(`layout`) AND `layout` NOT GLOB '*[^A-Za-z0-9_-]*' AND instr(`layout`, '_') = 0));
--> statement-breakpoint
CREATE INDEX `products_page_template_idx` ON `products` (`page_template`) WHERE "products"."page_template" IS NOT NULL;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `cdep_pages_upd`;
--> statement-breakpoint
CREATE TRIGGER `cdep_pages_upd` AFTER UPDATE ON `pages`
WHEN (OLD.`id` IS NOT NEW.`id` OR OLD.`content_type` IS NOT NEW.`content_type` OR OLD.`title` IS NOT NEW.`title` OR OLD.`slug` IS NOT NEW.`slug` OR OLD.`content` IS NOT NEW.`content` OR OLD.`excerpt` IS NOT NEW.`excerpt` OR OLD.`author` IS NOT NEW.`author` OR OLD.`tags` IS NOT NEW.`tags` OR OLD.`meta_title` IS NOT NEW.`meta_title` OR OLD.`meta_description` IS NOT NEW.`meta_description` OR OLD.`canonical_path` IS NOT NEW.`canonical_path` OR OLD.`no_index` IS NOT NEW.`no_index` OR OLD.`exclude_from_sitemap` IS NOT NEW.`exclude_from_sitemap` OR OLD.`is_published` IS NOT NEW.`is_published` OR OLD.`hide_header` IS NOT NEW.`hide_header` OR OLD.`hide_footer` IS NOT NEW.`hide_footer` OR OLD.`hide_title` IS NOT NEW.`hide_title` OR OLD.`featured_image` IS NOT NEW.`featured_image` OR OLD.`published_at` IS NOT NEW.`published_at` OR OLD.`sort_order` IS NOT NEW.`sort_order` OR OLD.`created_at` IS NOT NEW.`created_at` OR OLD.`deleted_at` IS NOT NEW.`deleted_at` OR OLD.`layout` IS NOT NEW.`layout`)
BEGIN
  INSERT INTO `cache_dep` (`dep`, `seq`)
  SELECT key_rows.dep, COALESCE((SELECT `seq` FROM `cache_clock` WHERE `id` = 1), 0) + 1 FROM (SELECT key_list.value AS dep FROM json_each(json_array('pg:' || NEW.`id`, 'pg:*', 't:pages')) AS key_list) AS key_rows
  WHERE key_rows.dep IS NOT NULL AND COALESCE((SELECT `coarse` FROM `cache_clock` WHERE `id` = 1), 0) = 0
  UNION ALL SELECT 'store', COALESCE((SELECT `seq` FROM `cache_clock` WHERE `id` = 1), 0) + 1 WHERE COALESCE((SELECT `coarse` FROM `cache_clock` WHERE `id` = 1), 0) = 1
  ON CONFLICT (`dep`) DO UPDATE SET `seq` = excluded.`seq`;
END;
--> statement-breakpoint
CREATE TRIGGER `cdep_categories_product_layout` AFTER UPDATE ON `categories`
WHEN (OLD.`product_layout` IS NOT NEW.`product_layout` OR OLD.`deleted_at` IS NOT NEW.`deleted_at`)
BEGIN
  INSERT INTO `cache_dep` (`dep`, `seq`)
  SELECT key_rows.dep, COALESCE((SELECT `seq` FROM `cache_clock` WHERE `id` = 1), 0) + 1 FROM (SELECT key_list.value AS dep FROM json_each(json_array('cl:' || NEW.`id`, 't:categories')) AS key_list) AS key_rows
  WHERE key_rows.dep IS NOT NULL AND COALESCE((SELECT `coarse` FROM `cache_clock` WHERE `id` = 1), 0) = 0
  UNION ALL SELECT 'store', COALESCE((SELECT `seq` FROM `cache_clock` WHERE `id` = 1), 0) + 1 WHERE COALESCE((SELECT `coarse` FROM `cache_clock` WHERE `id` = 1), 0) = 1
  ON CONFLICT (`dep`) DO UPDATE SET `seq` = excluded.`seq`;
END;
--> statement-breakpoint
CREATE TRIGGER `cdep_categories_product_layout_old` AFTER UPDATE ON `categories`
WHEN (OLD.`product_layout` IS NOT NEW.`product_layout` OR OLD.`deleted_at` IS NOT NEW.`deleted_at`)
  AND (OLD.`id` IS NOT NEW.`id`)
BEGIN
  INSERT INTO `cache_dep` (`dep`, `seq`)
  SELECT key_rows.dep, COALESCE((SELECT `seq` FROM `cache_clock` WHERE `id` = 1), 0) + 1 FROM (SELECT key_list.value AS dep FROM json_each(json_array('cl:' || OLD.`id`, 't:categories')) AS key_list) AS key_rows
  WHERE key_rows.dep IS NOT NULL AND COALESCE((SELECT `coarse` FROM `cache_clock` WHERE `id` = 1), 0) = 0
  UNION ALL SELECT 'store', COALESCE((SELECT `seq` FROM `cache_clock` WHERE `id` = 1), 0) + 1 WHERE COALESCE((SELECT `coarse` FROM `cache_clock` WHERE `id` = 1), 0) = 1
  ON CONFLICT (`dep`) DO UPDATE SET `seq` = excluded.`seq`;
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (309, '0309_layouts', '956a35f05c9cb2817fb49861672a8dc622580828db350cf47a445c3f33eaf2cb');
