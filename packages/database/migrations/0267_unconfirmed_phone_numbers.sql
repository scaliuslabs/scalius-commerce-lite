-- A phone typed without its country code used to be read as a Bangladeshi one
-- wherever the store sells: a British 01782 345678 was saved as +8801782345678,
-- a number that belongs to somebody in Bangladesh. Proving that number by a
-- code must not hand them the record or its orders. Every record with such a
-- number and an address or an order abroad is marked, one in the trash too (its
-- orders still follow the phone), unless its account proved the number. Nobody
-- joins it by its phone, its orders in Bangladesh still do, and staff confirm or
-- correct each number:
--   SELECT id, name, phone FROM customers WHERE phone_unconfirmed = 1 AND deleted_at IS NULL
-- rewrites customers: one write for each record with a +880 number and an address or an order in another country, at most the store's customers abroad
ALTER TABLE `customers` ADD `phone_unconfirmed` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE `customers` SET `phone_unconfirmed` = 1
WHERE `phone` LIKE '+880%' AND `phone_verified_at` IS NULL
  AND (`id` IN (SELECT `customer_id` FROM `customer_addresses` WHERE `country_code` <> 'BD')
    OR `id` IN (SELECT `customer_id` FROM `orders` WHERE `shipping_country_code` <> 'BD'));
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (267, '0267_unconfirmed_phone_numbers', 'c9059855a52a792baa7c74e1aea3ea43d6e552cbc972d69f80c525893abd3a7d');
