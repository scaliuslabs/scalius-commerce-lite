-- A phone typed without its country code used to be read as a Bangladeshi one
-- wherever the store sells: a British 01782 345678 was saved as +8801782345678,
-- a number that belongs to somebody in Bangladesh. Proving that number by a
-- code must not hand them the record or its orders.
--
-- The doubt is about a number where it was typed. order_phone_doubts names the
-- orders with such a number that went abroad, whatever became of their customer:
-- they join no account by their phone. An order that ships nothing and names no
-- country is in doubt when anything else says abroad: no active market sells to
-- Bangladesh, its customer has an address or an order abroad, or the same number
-- stands on an order abroad. A store that sells to both and knows no more of the
-- buyer cannot tell: such an order keeps its number.
-- phone_unconfirmed marks the records with such a number, one in the trash too,
-- that have an address or an order abroad, an order in doubt, or, where no active
-- market sells to Bangladesh, no address there; unless the account proved the
-- number. Staff confirm or correct each number:
--   SELECT id, name, phone FROM customers WHERE phone_unconfirmed = 1 AND deleted_at IS NULL
-- rewrites order_phone_doubts: one new row per order without an account whose number is a +880 one and that went abroad, or ships nothing and is in doubt as above: none in a store that sells only to Bangladesh
-- rewrites customers: one write for each record with a +880 number and a sign of another country, as above: none in a store that sells only to Bangladesh
CREATE TABLE `order_phone_doubts` (
	`order_id` text PRIMARY KEY NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `order_phone_doubts` (`order_id`) SELECT `id` FROM `orders`
WHERE `customer_phone` LIKE '+880%' AND `account_owner_customer_id` IS NULL AND (`shipping_country_code` <> 'BD' OR `billing_country_code` <> 'BD'
  OR (`requires_shipping` = 0 AND `shipping_country_code` IS NULL AND `billing_country_code` IS NULL AND (NOT EXISTS (SELECT 1 FROM `market_countries` INNER JOIN `markets` ON `markets`.`id` = `market_countries`.`market_id` WHERE `market_countries`.`country_code` = 'BD' AND `markets`.`status` = 'active')
    OR `customer_id` IN (SELECT `customer_id` FROM `customer_addresses` WHERE `country_code` <> 'BD')
    OR `customer_id` IN (SELECT `customer_id` FROM `orders` WHERE `shipping_country_code` <> 'BD' OR `billing_country_code` <> 'BD')
    OR `customer_phone` IN (SELECT `customer_phone` FROM `orders` WHERE `shipping_country_code` <> 'BD' OR `billing_country_code` <> 'BD'))));
--> statement-breakpoint
ALTER TABLE `customers` ADD `phone_unconfirmed` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE `customers` SET `phone_unconfirmed` = 1
WHERE `phone` LIKE '+880%' AND `phone_verified_at` IS NULL
  AND (`id` IN (SELECT `customer_id` FROM `customer_addresses` WHERE `country_code` <> 'BD')
    OR `id` IN (SELECT `customer_id` FROM `orders` WHERE `shipping_country_code` <> 'BD' OR `billing_country_code` <> 'BD' OR `id` IN (SELECT `order_id` FROM `order_phone_doubts`))
    OR (NOT EXISTS (SELECT 1 FROM `market_countries` INNER JOIN `markets` ON `markets`.`id` = `market_countries`.`market_id` WHERE `market_countries`.`country_code` = 'BD' AND `markets`.`status` = 'active') AND `id` NOT IN (SELECT `customer_id` FROM `customer_addresses` WHERE `country_code` = 'BD')));
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (281, '0281_unconfirmed_phone_numbers', '30bdf6fdb1d86a270d6f416617f109e189af6684c5aeed308580da7098868eb3');
