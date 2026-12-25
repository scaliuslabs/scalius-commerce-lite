-- See ../0248_unconfirmed_phone_numbers.sql.
ALTER TABLE "customers" ADD COLUMN "phone_unconfirmed" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE "customers" SET "phone_unconfirmed" = 1
WHERE "phone" LIKE '+880%' AND "account_claimed_at" IS NULL AND "deleted_at" IS NULL
  AND "id" IN (SELECT "customer_id" FROM "customer_addresses" WHERE "country_code" <> 'BD')
  AND NOT EXISTS (SELECT 1 FROM "customer_addresses" AS "at_home" WHERE "at_home"."customer_id" = "customers"."id" AND "at_home"."country_code" = 'BD');
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (248, '0248_unconfirmed_phone_numbers', '5224da1497f7c89e09e91cbf024a43d81d65b7dd7d7a17b7cd97807f8ecf6a83');
