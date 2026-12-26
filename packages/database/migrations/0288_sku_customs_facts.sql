-- What customs asks about a SKU when a parcel with it leaves the country: its tariff (HS) code, where it was made and
-- what it is in English. All three are null on every SKU of a shop that never sends one abroad.
ALTER TABLE `product_variants` ADD `customs_code` text;
--> statement-breakpoint
ALTER TABLE `product_variants` ADD `origin_country` text;
--> statement-breakpoint
ALTER TABLE `product_variants` ADD `customs_description` text;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (288, '0288_sku_customs_facts', '4a5e4fe20056e1faf87481ac46676671b78d66b3820dc73bc35112367bf3d2f3');
