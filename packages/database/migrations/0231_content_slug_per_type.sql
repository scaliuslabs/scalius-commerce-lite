-- A page's address is /<slug> and an article's /blog/<slug>, so a slug is
-- unique per content type, not across both: an article `foo` no longer
-- blocks a page `foo`. A row in trash keeps its slug (as products,
-- categories, collections and brands do), so a restore never takes another
-- row's address. The localized handle guards of 0121 compare a handle with
-- the source slugs of its own content type the same way.
-- rewrites pages: one entry of the new unique index per page and article, bounded by the store's content count
DROP INDEX `pages_slug_idx`;
--> statement-breakpoint
CREATE UNIQUE INDEX `pages_content_type_slug_idx` ON `pages` (`content_type`,`slug`);
--> statement-breakpoint
DROP TRIGGER IF EXISTS `localized_slugs_source_taken_insert`;
--> statement-breakpoint
CREATE TRIGGER `localized_slugs_source_taken_insert`
BEFORE INSERT ON `localized_slugs`
WHEN (NEW.`resource_type` = 'product' AND EXISTS (SELECT 1 FROM `products` WHERE `products`.`slug` = NEW.`slug` AND `products`.`id` <> NEW.`resource_id`)) OR (NEW.`resource_type` = 'category' AND EXISTS (SELECT 1 FROM `categories` WHERE `categories`.`slug` = NEW.`slug` AND `categories`.`id` <> NEW.`resource_id`)) OR (NEW.`resource_type` = 'brand' AND EXISTS (SELECT 1 FROM `brands` WHERE `brands`.`slug` = NEW.`slug` AND `brands`.`id` <> NEW.`resource_id`)) OR (NEW.`resource_type` = 'page' AND EXISTS (SELECT 1 FROM `pages` WHERE `pages`.`content_type` = (SELECT `handle_page`.`content_type` FROM `pages` AS `handle_page` WHERE `handle_page`.`id` = NEW.`resource_id`) AND `pages`.`slug` = NEW.`slug` AND `pages`.`id` <> NEW.`resource_id`))
BEGIN
  SELECT RAISE(ABORT, 'LOCALIZED_SLUG_TAKEN');
END;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `localized_slugs_source_taken_update`;
--> statement-breakpoint
CREATE TRIGGER `localized_slugs_source_taken_update`
BEFORE UPDATE OF `resource_type`, `resource_id`, `slug` ON `localized_slugs`
WHEN (NEW.`resource_type` = 'product' AND EXISTS (SELECT 1 FROM `products` WHERE `products`.`slug` = NEW.`slug` AND `products`.`id` <> NEW.`resource_id`)) OR (NEW.`resource_type` = 'category' AND EXISTS (SELECT 1 FROM `categories` WHERE `categories`.`slug` = NEW.`slug` AND `categories`.`id` <> NEW.`resource_id`)) OR (NEW.`resource_type` = 'brand' AND EXISTS (SELECT 1 FROM `brands` WHERE `brands`.`slug` = NEW.`slug` AND `brands`.`id` <> NEW.`resource_id`)) OR (NEW.`resource_type` = 'page' AND EXISTS (SELECT 1 FROM `pages` WHERE `pages`.`content_type` = (SELECT `handle_page`.`content_type` FROM `pages` AS `handle_page` WHERE `handle_page`.`id` = NEW.`resource_id`) AND `pages`.`slug` = NEW.`slug` AND `pages`.`id` <> NEW.`resource_id`))
BEGIN
  SELECT RAISE(ABORT, 'LOCALIZED_SLUG_TAKEN');
END;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `pages_localized_slug_taken_insert`;
--> statement-breakpoint
CREATE TRIGGER `pages_localized_slug_taken_insert`
BEFORE INSERT ON `pages`
WHEN EXISTS (SELECT 1 FROM `localized_slugs` JOIN `pages` AS `handle_page` ON `handle_page`.`id` = `localized_slugs`.`resource_id` WHERE `localized_slugs`.`resource_type` = 'page' AND `localized_slugs`.`slug` = NEW.`slug` AND `localized_slugs`.`resource_id` <> NEW.`id` AND `handle_page`.`content_type` = NEW.`content_type`)
BEGIN
  SELECT RAISE(ABORT, 'LOCALIZED_SLUG_TAKEN');
END;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `pages_localized_slug_taken_update`;
--> statement-breakpoint
CREATE TRIGGER `pages_localized_slug_taken_update`
BEFORE UPDATE OF `slug`, `content_type` ON `pages`
WHEN EXISTS (SELECT 1 FROM `localized_slugs` JOIN `pages` AS `handle_page` ON `handle_page`.`id` = `localized_slugs`.`resource_id` WHERE `localized_slugs`.`resource_type` = 'page' AND `localized_slugs`.`slug` = NEW.`slug` AND `localized_slugs`.`resource_id` <> NEW.`id` AND `handle_page`.`content_type` = NEW.`content_type`)
BEGIN
  SELECT RAISE(ABORT, 'LOCALIZED_SLUG_TAKEN');
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (231, '0231_content_slug_per_type', 'b89be376252308a9f743f3529a2ba60bbedd21fedef0e3384fa3191435bc7be3');
