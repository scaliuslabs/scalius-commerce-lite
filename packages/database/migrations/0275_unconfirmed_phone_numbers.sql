-- A phone typed without its country code used to be read as a Bangladeshi one
-- wherever the store sells: a British 01782 345678 was saved as +8801782345678,
-- a number that belongs to somebody in Bangladesh. Proving that number by a
-- code must not hand them the record or its orders.
--
-- The doubt is about a number where it was typed. order_phone_doubts names the
-- orders with such a number that went abroad, whatever became of their customer:
-- they join no account by their phone. phone_unconfirmed marks the records with
-- such a number and an address or an order abroad, one in the trash too, unless
-- its account proved the number; their orders that ship nothing say no country,
-- so they share the doubt. Staff confirm or correct each number:
--   SELECT id, name, phone FROM customers WHERE phone_unconfirmed = 1 AND deleted_at IS NULL
-- rewrites order_phone_doubts: one new row per order abroad that no account owns and whose number is a +880 one, and per order without an address of the records marked
-- rewrites customers: one write for each record with a +880 number and an address or an order in another country, at most the store's customers abroad
CREATE TABLE `order_phone_doubts` (
	`order_id` text PRIMARY KEY NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `order_phone_doubts` (`order_id`) SELECT `id` FROM `orders`
WHERE `customer_phone` LIKE '+880%' AND `account_owner_customer_id` IS NULL AND (`shipping_country_code` <> 'BD' OR `billing_country_code` <> 'BD');
--> statement-breakpoint
ALTER TABLE `customers` ADD `phone_unconfirmed` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE `customers` SET `phone_unconfirmed` = 1
WHERE `phone` LIKE '+880%' AND `phone_verified_at` IS NULL
  AND (`id` IN (SELECT `customer_id` FROM `customer_addresses` WHERE `country_code` <> 'BD')
    OR `id` IN (SELECT `customer_id` FROM `orders` WHERE `shipping_country_code` <> 'BD' OR `billing_country_code` <> 'BD'));
--> statement-breakpoint
INSERT INTO `order_phone_doubts` (`order_id`) SELECT `orders`.`id` FROM `customers` INNER JOIN `orders` ON `orders`.`customer_id` = `customers`.`id`
WHERE `customers`.`phone_unconfirmed` = 1 AND `orders`.`customer_phone` = `customers`.`phone` AND `orders`.`account_owner_customer_id` IS NULL AND `orders`.`requires_shipping` = 0
  AND `orders`.`id` NOT IN (SELECT `order_id` FROM `order_phone_doubts`);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (275, '0275_unconfirmed_phone_numbers', '46c5193c7f42964175e53ee77961a7355573010e2e95093ee01d7474dc560574');
