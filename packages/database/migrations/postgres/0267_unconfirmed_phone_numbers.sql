-- See ../0267_unconfirmed_phone_numbers.sql.
ALTER TABLE "customers" ADD COLUMN "phone_unconfirmed" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE "customers" SET "phone_unconfirmed" = 1
WHERE "phone" LIKE '+880%' AND "phone_verified_at" IS NULL
  AND ("id" IN (SELECT "customer_id" FROM "customer_addresses" WHERE "country_code" <> 'BD')
    OR "id" IN (SELECT "customer_id" FROM "orders" WHERE "shipping_country_code" <> 'BD'));
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (267, '0267_unconfirmed_phone_numbers', 'c9059855a52a792baa7c74e1aea3ea43d6e552cbc972d69f80c525893abd3a7d');
