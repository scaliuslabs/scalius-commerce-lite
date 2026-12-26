-- A supplier may send more than was ordered. The units beyond the ordered quantity are counted apart, so what an order
-- still waits for never falls below 0. Before, a receipt of 31 of 30 was refused.
ALTER TABLE `purchase_order_lines` ADD `extra_quantity` integer DEFAULT 0 NOT NULL
  CONSTRAINT "purchase_order_lines_extra_nonnegative" CHECK(`extra_quantity` >= 0);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (287, '0287_purchase_order_extra_units', 'dae963055692874e1f4cb27b56abfc2d5365109dbd8f250f7ca4d95342a5cefd');
