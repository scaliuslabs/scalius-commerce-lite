-- The SKUs that need restocking: see ../0273_inventory_restock.sql.
CREATE TABLE "inventory_restock" (
	"variant_id" text COLLATE "C" PRIMARY KEY NOT NULL,
	FOREIGN KEY ("variant_id") REFERENCES "product_variants"("id") ON UPDATE no action ON DELETE cascade DEFERRABLE INITIALLY DEFERRED
);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."inventory_restock_new_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((NEW.deleted_at IS NULL AND NEW.track_inventory <> 0
  AND NEW.stock - NEW.reserved_stock <= COALESCE(NEW.low_stock_threshold,
    (SELECT CAST(json_extract(value, '$.defaultLowStockThreshold') AS bigint) FROM settings WHERE category = 'inventory' AND key = 'document' AND json_valid(value)), 0)), false) THEN
    RETURN NEW;
  END IF;
  INSERT INTO inventory_restock (variant_id) VALUES (NEW.id) ON CONFLICT (variant_id) DO NOTHING;
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "inventory_restock_new"
AFTER INSERT ON "product_variants"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."inventory_restock_new_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."inventory_restock_in_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((NEW.deleted_at IS NULL AND NEW.track_inventory <> 0
  AND NEW.stock - NEW.reserved_stock <= COALESCE(NEW.low_stock_threshold,
    (SELECT CAST(json_extract(value, '$.defaultLowStockThreshold') AS bigint) FROM settings WHERE category = 'inventory' AND key = 'document' AND json_valid(value)), 0)), false) THEN
    RETURN NEW;
  END IF;
  INSERT INTO inventory_restock (variant_id) VALUES (NEW.id) ON CONFLICT (variant_id) DO NOTHING;
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "inventory_restock_in"
AFTER UPDATE OF "stock", "reserved_stock", "low_stock_threshold", "track_inventory", "deleted_at" ON "product_variants"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."inventory_restock_in_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."inventory_restock_out_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((NEW.deleted_at IS NOT NULL OR NEW.track_inventory = 0
  OR NEW.stock - NEW.reserved_stock > COALESCE(NEW.low_stock_threshold,
    (SELECT CAST(json_extract(value, '$.defaultLowStockThreshold') AS bigint) FROM settings WHERE category = 'inventory' AND key = 'document' AND json_valid(value)), 0)), false) THEN
    RETURN NEW;
  END IF;
  DELETE FROM inventory_restock WHERE variant_id = NEW.id;
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "inventory_restock_out"
AFTER UPDATE OF "stock", "reserved_stock", "low_stock_threshold", "track_inventory", "deleted_at" ON "product_variants"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."inventory_restock_out_fn"();
--> statement-breakpoint
INSERT INTO inventory_restock (variant_id) SELECT id FROM product_variants
WHERE deleted_at IS NULL AND track_inventory <> 0
  AND stock - reserved_stock <= COALESCE(low_stock_threshold,
    (SELECT CAST(json_extract(value, '$.defaultLowStockThreshold') AS bigint) FROM settings WHERE category = 'inventory' AND key = 'document' AND json_valid(value)), 0);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (273, '0273_inventory_restock', '2f0e0c570d23827b23763157b80626d31b6c36b1f5df5d736f9dfedd470a0e67');
