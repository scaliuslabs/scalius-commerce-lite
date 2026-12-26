-- See ../0297_sku_customs_facts.sql.
ALTER TABLE "product_variants" ADD COLUMN "customs_code" text COLLATE "C";
--> statement-breakpoint
ALTER TABLE "product_variants" ADD COLUMN "origin_country" text COLLATE "C";
--> statement-breakpoint
ALTER TABLE "product_variants" ADD COLUMN "customs_description" text COLLATE "C";
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (297, '0297_sku_customs_facts', '4a5e4fe20056e1faf87481ac46676671b78d66b3820dc73bc35112367bf3d2f3');
