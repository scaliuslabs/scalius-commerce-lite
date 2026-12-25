-- Orders paid more than their total (a delivery charge that came down after payment): Money to return
-- lists them, and reads them alone.
-- rewrites orders: one entry of the new index per order paid beyond its total, bounded by those orders
CREATE INDEX `orders_overpaid_idx` ON `orders` (`id`) WHERE "orders"."paid_amount_minor" > "orders"."total_amount_minor";
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (255, '0255_orders_paid_beyond_total', 'e5b4c9f2f6b5ce96fd6017b209074ef20ccac0395ea078dcf81c10fb0bdf1789');
