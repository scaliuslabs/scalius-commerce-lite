-- See ../0277_unconfirmed_phone_numbers.sql.
CREATE TABLE "order_phone_doubts" (
	"order_id" text PRIMARY KEY NOT NULL,
	FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO "order_phone_doubts" ("order_id") SELECT "id" FROM "orders"
WHERE "customer_phone" LIKE '+880%' AND "account_owner_customer_id" IS NULL AND ("shipping_country_code" <> 'BD' OR "billing_country_code" <> 'BD'
  OR ("requires_shipping" = 0 AND "shipping_country_code" IS NULL AND "billing_country_code" IS NULL AND (NOT EXISTS (SELECT 1 FROM "market_countries" INNER JOIN "markets" ON "markets"."id" = "market_countries"."market_id" WHERE "market_countries"."country_code" = 'BD' AND "markets"."status" = 'active')
    OR "customer_id" IN (SELECT "customer_id" FROM "customer_addresses" WHERE "country_code" <> 'BD')
    OR "customer_id" IN (SELECT "customer_id" FROM "orders" WHERE "shipping_country_code" <> 'BD' OR "billing_country_code" <> 'BD')
    OR "customer_phone" IN (SELECT "customer_phone" FROM "orders" WHERE "shipping_country_code" <> 'BD' OR "billing_country_code" <> 'BD'))));
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "phone_unconfirmed" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE "customers" SET "phone_unconfirmed" = 1
WHERE "phone" LIKE '+880%' AND "phone_verified_at" IS NULL
  AND ("id" IN (SELECT "customer_id" FROM "customer_addresses" WHERE "country_code" <> 'BD')
    OR "id" IN (SELECT "customer_id" FROM "orders" WHERE "shipping_country_code" <> 'BD' OR "billing_country_code" <> 'BD' OR "id" IN (SELECT "order_id" FROM "order_phone_doubts"))
    OR (NOT EXISTS (SELECT 1 FROM "market_countries" INNER JOIN "markets" ON "markets"."id" = "market_countries"."market_id" WHERE "market_countries"."country_code" = 'BD' AND "markets"."status" = 'active') AND "id" NOT IN (SELECT "customer_id" FROM "customer_addresses" WHERE "country_code" = 'BD')));
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (277, '0277_unconfirmed_phone_numbers', '30bdf6fdb1d86a270d6f416617f109e189af6684c5aeed308580da7098868eb3');
