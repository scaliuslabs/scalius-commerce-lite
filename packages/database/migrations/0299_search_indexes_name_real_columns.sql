-- Hosted D1 refuses every MATCH on an external-content FTS5 table that declares a column its content lacks ("no
-- such column: T.order_id"), so order search and the page search of GET /search answered 500: orders_fts named
-- orders.id "order_id" and pages_fts named pages.content "content_col" since 0000. Both tables are declared again
-- with their source's column names and filled, every row in the form search reads today (never FTS5 'rebuild': that
-- reads the raw columns). Nothing else writes orders or pages while the file runs, and the triggers are absent while
-- it fills. The other FTS5 tables name real columns and stay as they are. Turso and PostgreSQL have no such table.
-- rewrites orders_fts: one entry per order, written again into the new table (about one row written per order)
-- rewrites pages_fts: one entry per page, written again into the new table (bounded by the store's page count)
-- rewrites settings: at most the two old-through rows of these tables
DROP TRIGGER IF EXISTS `orders_fts_after_insert`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `orders_fts_before_delete`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `orders_fts_before_update`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `orders_fts_after_update`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `pages_fts_after_insert`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `pages_fts_before_delete`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `pages_fts_before_update`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `pages_fts_after_update`;
--> statement-breakpoint
DROP TABLE IF EXISTS `orders_fts`;
--> statement-breakpoint
DROP TABLE IF EXISTS `pages_fts`;
--> statement-breakpoint
CREATE VIRTUAL TABLE orders_fts USING fts5(
  customer_name,
  customer_phone,
  customer_email,
  id,
  content='orders',
  content_rowid='rowid',
  tokenize = "unicode61 categories 'L* N* Co Mc Mn' remove_diacritics 2"
);
--> statement-breakpoint
CREATE VIRTUAL TABLE pages_fts USING fts5(
  title,
  content,
  content='pages',
  content_rowid='rowid',
  tokenize = "unicode61 categories 'L* N* Co Mc Mn' remove_diacritics 2"
);
--> statement-breakpoint
INSERT INTO `orders_fts` (`rowid`, `customer_name`, `customer_phone`, `customer_email`, `id`) SELECT src.`rowid`, replace(replace(replace(replace(replace(substr(src.customer_name, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), replace(replace(replace(replace(replace(substr(src.customer_phone, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), replace(replace(replace(replace(replace(substr(src.customer_email, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), replace(replace(replace(replace(replace(substr(src.id, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) FROM `orders` AS src WHERE src.`rowid` <= (SELECT max(`rowid`) FROM `orders`) / 8 * 1;
--> statement-breakpoint
INSERT INTO `orders_fts` (`rowid`, `customer_name`, `customer_phone`, `customer_email`, `id`) SELECT src.`rowid`, replace(replace(replace(replace(replace(substr(src.customer_name, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), replace(replace(replace(replace(replace(substr(src.customer_phone, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), replace(replace(replace(replace(replace(substr(src.customer_email, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), replace(replace(replace(replace(replace(substr(src.id, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) FROM `orders` AS src WHERE src.`rowid` > (SELECT max(`rowid`) FROM `orders`) / 8 * 1 AND src.`rowid` <= (SELECT max(`rowid`) FROM `orders`) / 8 * 2;
--> statement-breakpoint
INSERT INTO `orders_fts` (`rowid`, `customer_name`, `customer_phone`, `customer_email`, `id`) SELECT src.`rowid`, replace(replace(replace(replace(replace(substr(src.customer_name, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), replace(replace(replace(replace(replace(substr(src.customer_phone, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), replace(replace(replace(replace(replace(substr(src.customer_email, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), replace(replace(replace(replace(replace(substr(src.id, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) FROM `orders` AS src WHERE src.`rowid` > (SELECT max(`rowid`) FROM `orders`) / 8 * 2 AND src.`rowid` <= (SELECT max(`rowid`) FROM `orders`) / 8 * 3;
--> statement-breakpoint
INSERT INTO `orders_fts` (`rowid`, `customer_name`, `customer_phone`, `customer_email`, `id`) SELECT src.`rowid`, replace(replace(replace(replace(replace(substr(src.customer_name, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), replace(replace(replace(replace(replace(substr(src.customer_phone, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), replace(replace(replace(replace(replace(substr(src.customer_email, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), replace(replace(replace(replace(replace(substr(src.id, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) FROM `orders` AS src WHERE src.`rowid` > (SELECT max(`rowid`) FROM `orders`) / 8 * 3 AND src.`rowid` <= (SELECT max(`rowid`) FROM `orders`) / 8 * 4;
--> statement-breakpoint
INSERT INTO `orders_fts` (`rowid`, `customer_name`, `customer_phone`, `customer_email`, `id`) SELECT src.`rowid`, replace(replace(replace(replace(replace(substr(src.customer_name, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), replace(replace(replace(replace(replace(substr(src.customer_phone, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), replace(replace(replace(replace(replace(substr(src.customer_email, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), replace(replace(replace(replace(replace(substr(src.id, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) FROM `orders` AS src WHERE src.`rowid` > (SELECT max(`rowid`) FROM `orders`) / 8 * 4 AND src.`rowid` <= (SELECT max(`rowid`) FROM `orders`) / 8 * 5;
--> statement-breakpoint
INSERT INTO `orders_fts` (`rowid`, `customer_name`, `customer_phone`, `customer_email`, `id`) SELECT src.`rowid`, replace(replace(replace(replace(replace(substr(src.customer_name, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), replace(replace(replace(replace(replace(substr(src.customer_phone, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), replace(replace(replace(replace(replace(substr(src.customer_email, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), replace(replace(replace(replace(replace(substr(src.id, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) FROM `orders` AS src WHERE src.`rowid` > (SELECT max(`rowid`) FROM `orders`) / 8 * 5 AND src.`rowid` <= (SELECT max(`rowid`) FROM `orders`) / 8 * 6;
--> statement-breakpoint
INSERT INTO `orders_fts` (`rowid`, `customer_name`, `customer_phone`, `customer_email`, `id`) SELECT src.`rowid`, replace(replace(replace(replace(replace(substr(src.customer_name, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), replace(replace(replace(replace(replace(substr(src.customer_phone, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), replace(replace(replace(replace(replace(substr(src.customer_email, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), replace(replace(replace(replace(replace(substr(src.id, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) FROM `orders` AS src WHERE src.`rowid` > (SELECT max(`rowid`) FROM `orders`) / 8 * 6 AND src.`rowid` <= (SELECT max(`rowid`) FROM `orders`) / 8 * 7;
--> statement-breakpoint
INSERT INTO `orders_fts` (`rowid`, `customer_name`, `customer_phone`, `customer_email`, `id`) SELECT src.`rowid`, replace(replace(replace(replace(replace(substr(src.customer_name, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), replace(replace(replace(replace(replace(substr(src.customer_phone, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), replace(replace(replace(replace(replace(substr(src.customer_email, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), replace(replace(replace(replace(replace(substr(src.id, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) FROM `orders` AS src WHERE src.`rowid` > (SELECT max(`rowid`) FROM `orders`) / 8 * 7;
--> statement-breakpoint
INSERT INTO `pages_fts` (`rowid`, `title`, `content`) SELECT src.`rowid`, replace(replace(replace(replace(replace(substr(src.title, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), coalesce(src.content_search_text, replace(replace(replace(replace(replace(substr(src.content, 1, 20000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492))) FROM `pages` AS src WHERE src.`rowid` <= (SELECT max(`rowid`) FROM `pages`) / 8 * 1;
--> statement-breakpoint
INSERT INTO `pages_fts` (`rowid`, `title`, `content`) SELECT src.`rowid`, replace(replace(replace(replace(replace(substr(src.title, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), coalesce(src.content_search_text, replace(replace(replace(replace(replace(substr(src.content, 1, 20000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492))) FROM `pages` AS src WHERE src.`rowid` > (SELECT max(`rowid`) FROM `pages`) / 8 * 1 AND src.`rowid` <= (SELECT max(`rowid`) FROM `pages`) / 8 * 2;
--> statement-breakpoint
INSERT INTO `pages_fts` (`rowid`, `title`, `content`) SELECT src.`rowid`, replace(replace(replace(replace(replace(substr(src.title, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), coalesce(src.content_search_text, replace(replace(replace(replace(replace(substr(src.content, 1, 20000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492))) FROM `pages` AS src WHERE src.`rowid` > (SELECT max(`rowid`) FROM `pages`) / 8 * 2 AND src.`rowid` <= (SELECT max(`rowid`) FROM `pages`) / 8 * 3;
--> statement-breakpoint
INSERT INTO `pages_fts` (`rowid`, `title`, `content`) SELECT src.`rowid`, replace(replace(replace(replace(replace(substr(src.title, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), coalesce(src.content_search_text, replace(replace(replace(replace(replace(substr(src.content, 1, 20000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492))) FROM `pages` AS src WHERE src.`rowid` > (SELECT max(`rowid`) FROM `pages`) / 8 * 3 AND src.`rowid` <= (SELECT max(`rowid`) FROM `pages`) / 8 * 4;
--> statement-breakpoint
INSERT INTO `pages_fts` (`rowid`, `title`, `content`) SELECT src.`rowid`, replace(replace(replace(replace(replace(substr(src.title, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), coalesce(src.content_search_text, replace(replace(replace(replace(replace(substr(src.content, 1, 20000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492))) FROM `pages` AS src WHERE src.`rowid` > (SELECT max(`rowid`) FROM `pages`) / 8 * 4 AND src.`rowid` <= (SELECT max(`rowid`) FROM `pages`) / 8 * 5;
--> statement-breakpoint
INSERT INTO `pages_fts` (`rowid`, `title`, `content`) SELECT src.`rowid`, replace(replace(replace(replace(replace(substr(src.title, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), coalesce(src.content_search_text, replace(replace(replace(replace(replace(substr(src.content, 1, 20000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492))) FROM `pages` AS src WHERE src.`rowid` > (SELECT max(`rowid`) FROM `pages`) / 8 * 5 AND src.`rowid` <= (SELECT max(`rowid`) FROM `pages`) / 8 * 6;
--> statement-breakpoint
INSERT INTO `pages_fts` (`rowid`, `title`, `content`) SELECT src.`rowid`, replace(replace(replace(replace(replace(substr(src.title, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), coalesce(src.content_search_text, replace(replace(replace(replace(replace(substr(src.content, 1, 20000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492))) FROM `pages` AS src WHERE src.`rowid` > (SELECT max(`rowid`) FROM `pages`) / 8 * 6 AND src.`rowid` <= (SELECT max(`rowid`) FROM `pages`) / 8 * 7;
--> statement-breakpoint
INSERT INTO `pages_fts` (`rowid`, `title`, `content`) SELECT src.`rowid`, replace(replace(replace(replace(replace(substr(src.title, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)), coalesce(src.content_search_text, replace(replace(replace(replace(replace(substr(src.content, 1, 20000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492))) FROM `pages` AS src WHERE src.`rowid` > (SELECT max(`rowid`) FROM `pages`) / 8 * 7;
--> statement-breakpoint
DELETE FROM `settings` WHERE `category` = 'maintenance' AND `key` IN ('fts5-old-through:orders', 'fts5-old-through:pages');
--> statement-breakpoint
CREATE TRIGGER `orders_fts_after_insert`
AFTER INSERT ON `orders`
BEGIN
  INSERT INTO `orders_fts` (`rowid`, `customer_name`, `customer_phone`, `customer_email`, `id`)
  SELECT NEW.`rowid`, (CASE WHEN zone.`current` THEN replace(replace(replace(replace(replace(substr(NEW.customer_name, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) ELSE NEW.`customer_name` END), (CASE WHEN zone.`current` THEN replace(replace(replace(replace(replace(substr(NEW.customer_phone, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) ELSE NEW.`customer_phone` END), (CASE WHEN zone.`current` THEN replace(replace(replace(replace(replace(substr(NEW.customer_email, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) ELSE NEW.`customer_email` END), (CASE WHEN zone.`current` THEN replace(replace(replace(replace(replace(substr(NEW.id, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) ELSE NEW.`id` END)
  FROM (SELECT NEW.`rowid` > COALESCE((SELECT CAST(`value` AS INTEGER) FROM `settings` WHERE `category` = 'maintenance' AND `key` = 'fts5-old-through:orders'), 0) AS `current`) AS zone;
END;
--> statement-breakpoint
CREATE TRIGGER `orders_fts_before_delete`
BEFORE DELETE ON `orders`
BEGIN
  INSERT INTO `orders_fts` (`orders_fts`, `rowid`, `customer_name`, `customer_phone`, `customer_email`, `id`)
  SELECT 'delete', OLD.`rowid`, (CASE WHEN zone.`current` THEN replace(replace(replace(replace(replace(substr(OLD.customer_name, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) ELSE OLD.`customer_name` END), (CASE WHEN zone.`current` THEN replace(replace(replace(replace(replace(substr(OLD.customer_phone, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) ELSE OLD.`customer_phone` END), (CASE WHEN zone.`current` THEN replace(replace(replace(replace(replace(substr(OLD.customer_email, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) ELSE OLD.`customer_email` END), (CASE WHEN zone.`current` THEN replace(replace(replace(replace(replace(substr(OLD.id, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) ELSE OLD.`id` END)
  FROM (SELECT OLD.`rowid` > COALESCE((SELECT CAST(`value` AS INTEGER) FROM `settings` WHERE `category` = 'maintenance' AND `key` = 'fts5-old-through:orders'), 0) AS `current`) AS zone;
END;
--> statement-breakpoint
CREATE TRIGGER `orders_fts_before_update`
BEFORE UPDATE OF `customer_name`, `customer_phone`, `customer_email`, `id` ON `orders`
WHEN ((OLD.customer_name IS NOT NEW.customer_name
    OR OLD.customer_phone IS NOT NEW.customer_phone
    OR OLD.customer_email IS NOT NEW.customer_email
    OR OLD.id IS NOT NEW.id)
    AND OLD.`rowid` > COALESCE((SELECT CAST(`value` AS INTEGER) FROM `settings` WHERE `category` = 'maintenance' AND `key` = 'fts5-old-through:orders'), 0))
  OR ((OLD.`customer_name` IS NOT NEW.`customer_name`
    OR OLD.`customer_phone` IS NOT NEW.`customer_phone`
    OR OLD.`customer_email` IS NOT NEW.`customer_email`
    OR OLD.`id` IS NOT NEW.`id`)
    AND OLD.`rowid` <= COALESCE((SELECT CAST(`value` AS INTEGER) FROM `settings` WHERE `category` = 'maintenance' AND `key` = 'fts5-old-through:orders'), 0))
BEGIN
  INSERT INTO `orders_fts` (`orders_fts`, `rowid`, `customer_name`, `customer_phone`, `customer_email`, `id`)
  SELECT 'delete', OLD.`rowid`, (CASE WHEN zone.`current` THEN replace(replace(replace(replace(replace(substr(OLD.customer_name, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) ELSE OLD.`customer_name` END), (CASE WHEN zone.`current` THEN replace(replace(replace(replace(replace(substr(OLD.customer_phone, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) ELSE OLD.`customer_phone` END), (CASE WHEN zone.`current` THEN replace(replace(replace(replace(replace(substr(OLD.customer_email, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) ELSE OLD.`customer_email` END), (CASE WHEN zone.`current` THEN replace(replace(replace(replace(replace(substr(OLD.id, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) ELSE OLD.`id` END)
  FROM (SELECT OLD.`rowid` > COALESCE((SELECT CAST(`value` AS INTEGER) FROM `settings` WHERE `category` = 'maintenance' AND `key` = 'fts5-old-through:orders'), 0) AS `current`) AS zone;
END;
--> statement-breakpoint
CREATE TRIGGER `orders_fts_after_update`
AFTER UPDATE OF `customer_name`, `customer_phone`, `customer_email`, `id` ON `orders`
WHEN ((OLD.customer_name IS NOT NEW.customer_name
    OR OLD.customer_phone IS NOT NEW.customer_phone
    OR OLD.customer_email IS NOT NEW.customer_email
    OR OLD.id IS NOT NEW.id)
    AND NEW.`rowid` > COALESCE((SELECT CAST(`value` AS INTEGER) FROM `settings` WHERE `category` = 'maintenance' AND `key` = 'fts5-old-through:orders'), 0))
  OR ((OLD.`customer_name` IS NOT NEW.`customer_name`
    OR OLD.`customer_phone` IS NOT NEW.`customer_phone`
    OR OLD.`customer_email` IS NOT NEW.`customer_email`
    OR OLD.`id` IS NOT NEW.`id`)
    AND NEW.`rowid` <= COALESCE((SELECT CAST(`value` AS INTEGER) FROM `settings` WHERE `category` = 'maintenance' AND `key` = 'fts5-old-through:orders'), 0))
BEGIN
  INSERT INTO `orders_fts` (`rowid`, `customer_name`, `customer_phone`, `customer_email`, `id`)
  SELECT NEW.`rowid`, (CASE WHEN zone.`current` THEN replace(replace(replace(replace(replace(substr(NEW.customer_name, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) ELSE NEW.`customer_name` END), (CASE WHEN zone.`current` THEN replace(replace(replace(replace(replace(substr(NEW.customer_phone, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) ELSE NEW.`customer_phone` END), (CASE WHEN zone.`current` THEN replace(replace(replace(replace(replace(substr(NEW.customer_email, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) ELSE NEW.`customer_email` END), (CASE WHEN zone.`current` THEN replace(replace(replace(replace(replace(substr(NEW.id, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) ELSE NEW.`id` END)
  FROM (SELECT NEW.`rowid` > COALESCE((SELECT CAST(`value` AS INTEGER) FROM `settings` WHERE `category` = 'maintenance' AND `key` = 'fts5-old-through:orders'), 0) AS `current`) AS zone;
END;
--> statement-breakpoint
CREATE TRIGGER `pages_fts_after_insert`
AFTER INSERT ON `pages`
BEGIN
  INSERT INTO `pages_fts` (`rowid`, `title`, `content`)
  SELECT NEW.`rowid`, (CASE WHEN zone.`current` THEN replace(replace(replace(replace(replace(substr(NEW.title, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) ELSE NEW.`title` END), (CASE WHEN zone.`current` THEN coalesce(NEW.content_search_text, replace(replace(replace(replace(replace(substr(NEW.content, 1, 20000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492))) ELSE NEW.`content` END)
  FROM (SELECT NEW.`rowid` > COALESCE((SELECT CAST(`value` AS INTEGER) FROM `settings` WHERE `category` = 'maintenance' AND `key` = 'fts5-old-through:pages'), 0) AS `current`) AS zone;
END;
--> statement-breakpoint
CREATE TRIGGER `pages_fts_before_delete`
BEFORE DELETE ON `pages`
BEGIN
  INSERT INTO `pages_fts` (`pages_fts`, `rowid`, `title`, `content`)
  SELECT 'delete', OLD.`rowid`, (CASE WHEN zone.`current` THEN replace(replace(replace(replace(replace(substr(OLD.title, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) ELSE OLD.`title` END), (CASE WHEN zone.`current` THEN coalesce(OLD.content_search_text, replace(replace(replace(replace(replace(substr(OLD.content, 1, 20000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492))) ELSE OLD.`content` END)
  FROM (SELECT OLD.`rowid` > COALESCE((SELECT CAST(`value` AS INTEGER) FROM `settings` WHERE `category` = 'maintenance' AND `key` = 'fts5-old-through:pages'), 0) AS `current`) AS zone;
END;
--> statement-breakpoint
CREATE TRIGGER `pages_fts_before_update`
BEFORE UPDATE OF `title`, `content`, `content_search_text` ON `pages`
WHEN ((OLD.title IS NOT NEW.title
    OR coalesce(OLD.content_search_text, substr(OLD.content, 1, 20000)) IS NOT coalesce(NEW.content_search_text, substr(NEW.content, 1, 20000)))
    AND OLD.`rowid` > COALESCE((SELECT CAST(`value` AS INTEGER) FROM `settings` WHERE `category` = 'maintenance' AND `key` = 'fts5-old-through:pages'), 0))
  OR ((OLD.`title` IS NOT NEW.`title`
    OR OLD.`content` IS NOT NEW.`content`)
    AND OLD.`rowid` <= COALESCE((SELECT CAST(`value` AS INTEGER) FROM `settings` WHERE `category` = 'maintenance' AND `key` = 'fts5-old-through:pages'), 0))
BEGIN
  INSERT INTO `pages_fts` (`pages_fts`, `rowid`, `title`, `content`)
  SELECT 'delete', OLD.`rowid`, (CASE WHEN zone.`current` THEN replace(replace(replace(replace(replace(substr(OLD.title, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) ELSE OLD.`title` END), (CASE WHEN zone.`current` THEN coalesce(OLD.content_search_text, replace(replace(replace(replace(replace(substr(OLD.content, 1, 20000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492))) ELSE OLD.`content` END)
  FROM (SELECT OLD.`rowid` > COALESCE((SELECT CAST(`value` AS INTEGER) FROM `settings` WHERE `category` = 'maintenance' AND `key` = 'fts5-old-through:pages'), 0) AS `current`) AS zone;
END;
--> statement-breakpoint
CREATE TRIGGER `pages_fts_after_update`
AFTER UPDATE OF `title`, `content`, `content_search_text` ON `pages`
WHEN ((OLD.title IS NOT NEW.title
    OR coalesce(OLD.content_search_text, substr(OLD.content, 1, 20000)) IS NOT coalesce(NEW.content_search_text, substr(NEW.content, 1, 20000)))
    AND NEW.`rowid` > COALESCE((SELECT CAST(`value` AS INTEGER) FROM `settings` WHERE `category` = 'maintenance' AND `key` = 'fts5-old-through:pages'), 0))
  OR ((OLD.`title` IS NOT NEW.`title`
    OR OLD.`content` IS NOT NEW.`content`)
    AND NEW.`rowid` <= COALESCE((SELECT CAST(`value` AS INTEGER) FROM `settings` WHERE `category` = 'maintenance' AND `key` = 'fts5-old-through:pages'), 0))
BEGIN
  INSERT INTO `pages_fts` (`rowid`, `title`, `content`)
  SELECT NEW.`rowid`, (CASE WHEN zone.`current` THEN replace(replace(replace(replace(replace(substr(NEW.title, 1, 2000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492)) ELSE NEW.`title` END), (CASE WHEN zone.`current` THEN coalesce(NEW.content_search_text, replace(replace(replace(replace(replace(substr(NEW.content, 1, 20000), char(8204), ''), char(8205), ''), char(2524), char(2465) || char(2492)), char(2525), char(2466) || char(2492)), char(2527), char(2479) || char(2492))) ELSE NEW.`content` END)
  FROM (SELECT NEW.`rowid` > COALESCE((SELECT CAST(`value` AS INTEGER) FROM `settings` WHERE `category` = 'maintenance' AND `key` = 'fts5-old-through:pages'), 0) AS `current`) AS zone;
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (299, '0299_search_indexes_name_real_columns', 'f9397f620a9064224903b311eaadd70e01fcd800e7157ee496bb40f752415d7f');
