-- "Highest total" orders the dashboard list by what each order is worth in the
-- shop's currency (`total_shop_minor`, at the rate the order keeps): the order's
-- own amount is in its market's currency, so a £100 order sorted below ৳200.
-- rewrites orders: one entry of the new index per order; no order row changes
CREATE INDEX "orders_list_shop_total_idx" ON "orders" ("deleted_at","archived_at","total_shop_minor","id");
--> statement-breakpoint
DROP INDEX "orders_list_total_idx";
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (242, '0242_order_list_shop_total', '576d1246c032a338f6c499fcaa7ed8552a98f318cb7cf4daf4074201eb29224d');
