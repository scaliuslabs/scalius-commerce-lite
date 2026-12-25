-- The SKUs that need restocking, kept by triggers (rules/inventory/restock-set-kept-by-triggers.md).
-- Additive: no table is rebuilt. A stock write writes this table only when a
-- SKU crosses its alert level.
-- rewrites inventory_restock: one row and its key entry per SKU at or under its alert level, at most the store's SKUs
CREATE TABLE `inventory_restock` (
	`variant_id` text PRIMARY KEY NOT NULL,
	FOREIGN KEY (`variant_id`) REFERENCES `product_variants`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TRIGGER inventory_restock_new
AFTER INSERT ON product_variants
WHEN NEW.deleted_at IS NULL AND NEW.track_inventory <> 0
  AND NEW.stock - NEW.reserved_stock <= COALESCE(NEW.low_stock_threshold,
    (SELECT CAST(json_extract(value, '$.defaultLowStockThreshold') AS INTEGER) FROM settings WHERE category = 'inventory' AND key = 'document' AND json_valid(value)), 0)
BEGIN
  INSERT INTO inventory_restock (variant_id) VALUES (NEW.id) ON CONFLICT (variant_id) DO NOTHING;
END;
--> statement-breakpoint
CREATE TRIGGER inventory_restock_in
AFTER UPDATE OF stock, reserved_stock, low_stock_threshold, track_inventory, deleted_at ON product_variants
WHEN NEW.deleted_at IS NULL AND NEW.track_inventory <> 0
  AND NEW.stock - NEW.reserved_stock <= COALESCE(NEW.low_stock_threshold,
    (SELECT CAST(json_extract(value, '$.defaultLowStockThreshold') AS INTEGER) FROM settings WHERE category = 'inventory' AND key = 'document' AND json_valid(value)), 0)
BEGIN
  INSERT INTO inventory_restock (variant_id) VALUES (NEW.id) ON CONFLICT (variant_id) DO NOTHING;
END;
--> statement-breakpoint
CREATE TRIGGER inventory_restock_out
AFTER UPDATE OF stock, reserved_stock, low_stock_threshold, track_inventory, deleted_at ON product_variants
WHEN NEW.deleted_at IS NOT NULL OR NEW.track_inventory = 0
  OR NEW.stock - NEW.reserved_stock > COALESCE(NEW.low_stock_threshold,
    (SELECT CAST(json_extract(value, '$.defaultLowStockThreshold') AS INTEGER) FROM settings WHERE category = 'inventory' AND key = 'document' AND json_valid(value)), 0)
BEGIN
  DELETE FROM inventory_restock WHERE variant_id = NEW.id;
END;
--> statement-breakpoint
INSERT INTO inventory_restock (variant_id) SELECT id FROM product_variants
WHERE deleted_at IS NULL AND track_inventory <> 0
  AND stock - reserved_stock <= COALESCE(low_stock_threshold,
    (SELECT CAST(json_extract(value, '$.defaultLowStockThreshold') AS INTEGER) FROM settings WHERE category = 'inventory' AND key = 'document' AND json_valid(value)), 0);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (245, '0245_inventory_restock', '2f0e0c570d23827b23763157b80626d31b6c36b1f5df5d736f9dfedd470a0e67');
