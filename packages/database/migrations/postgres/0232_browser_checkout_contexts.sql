-- Browser checkout onto the server-owned storefront context: see
-- ../0232_browser_checkout_contexts.sql. PostgreSQL alters the table in
-- place; the constraints match SQLite's.
ALTER TABLE "agent_storefront_contexts" ALTER COLUMN "grant_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "agent_storefront_contexts" ADD COLUMN "browser_token_hash" text COLLATE "C";
--> statement-breakpoint
ALTER TABLE "agent_storefront_contexts" ADD COLUMN "discount_codes_json" text COLLATE "C" DEFAULT '[]' NOT NULL;
--> statement-breakpoint
ALTER TABLE "agent_storefront_contexts" ADD COLUMN "presence" text COLLATE "C";
--> statement-breakpoint
UPDATE "agent_storefront_contexts" SET "discount_codes_json" = jsonb_build_array("discount_code")::text WHERE "discount_code" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "agent_storefront_contexts" DROP COLUMN "discount_code";
--> statement-breakpoint
ALTER TABLE "agent_storefront_contexts" DROP CONSTRAINT "agent_storefront_contexts_cart_json";
--> statement-breakpoint
ALTER TABLE "agent_storefront_contexts" ADD CONSTRAINT "agent_storefront_contexts_cart_json" CHECK(json_valid("agent_storefront_contexts"."cart_json") AND json_type("agent_storefront_contexts"."cart_json") = 'array' AND json_array_length("agent_storefront_contexts"."cart_json") BETWEEN 0 AND 99 AND length("agent_storefront_contexts"."cart_json") BETWEEN 2 AND 524288);
--> statement-breakpoint
ALTER TABLE "agent_storefront_contexts" ADD CONSTRAINT "agent_storefront_contexts_owner" CHECK(("agent_storefront_contexts"."grant_id" IS NULL) <> ("agent_storefront_contexts"."browser_token_hash" IS NULL));
--> statement-breakpoint
ALTER TABLE "agent_storefront_contexts" ADD CONSTRAINT "agent_storefront_contexts_browser_token_shape" CHECK("agent_storefront_contexts"."browser_token_hash" IS NULL OR (length("agent_storefront_contexts"."browser_token_hash") = 64 AND "agent_storefront_contexts"."browser_token_hash" !~ '[^0-9a-f]'));
--> statement-breakpoint
ALTER TABLE "agent_storefront_contexts" ADD CONSTRAINT "agent_storefront_contexts_discount_codes_json" CHECK(json_valid("agent_storefront_contexts"."discount_codes_json") AND json_type("agent_storefront_contexts"."discount_codes_json") = 'array' AND json_array_length("agent_storefront_contexts"."discount_codes_json") BETWEEN 0 AND 10 AND length("agent_storefront_contexts"."discount_codes_json") BETWEEN 2 AND 2048);
--> statement-breakpoint
ALTER TABLE "agent_storefront_contexts" ADD CONSTRAINT "agent_storefront_contexts_presence_shape" CHECK("agent_storefront_contexts"."presence" IS NULL OR length("agent_storefront_contexts"."presence") BETWEEN 2 AND 16);
--> statement-breakpoint
CREATE UNIQUE INDEX "agent_storefront_contexts_browser_token_idx" ON "agent_storefront_contexts" ("browser_token_hash");
--> statement-breakpoint
INSERT INTO "scalius_schema_migrations" ("version", "name", "source_sha256") VALUES (232, '0232_browser_checkout_contexts', 'cfbe3541bbb8eb01abd951eb0b0cb12671a773cd9f98d288ab458e26bd04d990');
