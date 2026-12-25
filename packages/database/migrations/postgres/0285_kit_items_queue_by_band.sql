-- See ../0285_kit_items_queue_by_band.sql.
CREATE OR REPLACE FUNCTION scalius_compat."product_variants_kit_items_queue_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce(((OLD."stock" IS DISTINCT FROM NEW."stock" OR OLD."reserved_stock" IS DISTINCT FROM NEW."reserved_stock" OR OLD."track_inventory" IS DISTINCT FROM NEW."track_inventory"
    OR OLD."fulfillment_kind" IS DISTINCT FROM NEW."fulfillment_kind" OR OLD."deleted_at" IS DISTINCT FROM NEW."deleted_at" OR OLD."stock_version" IS DISTINCT FROM NEW."stock_version")
  AND EXISTS (SELECT 1 FROM "variant_components" AS held_part WHERE held_part."component_variant_id" = NEW."id")
  AND (EXISTS (
  SELECT 1 FROM "variant_components" AS queued_part
  INNER JOIN "product_variants" AS queued_kit ON queued_kit."id" = queued_part."kit_variant_id"
  WHERE queued_part."component_variant_id" = NEW."id" AND (
    OLD."track_inventory" IS DISTINCT FROM NEW."track_inventory" OR OLD."deleted_at" IS DISTINCT FROM NEW."deleted_at" OR OLD."fulfillment_kind" IS DISTINCT FROM NEW."fulfillment_kind"
    OR (NEW."track_inventory" <> 0 AND (
      (OLD."stock" - OLD."reserved_stock" >= queued_part."quantity") <> (NEW."stock" - NEW."reserved_stock" >= queued_part."quantity")
      OR (OLD."stock" - OLD."reserved_stock" >= queued_part."quantity" * COALESCE(queued_kit."low_stock_threshold", (SELECT CAST(json_extract("value", '$.defaultLowStockThreshold') AS bigint) FROM "settings" WHERE "category" = 'inventory' AND "key" = 'document' AND json_valid("value")), 0) + queued_part."quantity")
        <> (NEW."stock" - NEW."reserved_stock" >= queued_part."quantity" * COALESCE(queued_kit."low_stock_threshold", (SELECT CAST(json_extract("value", '$.defaultLowStockThreshold') AS bigint) FROM "settings" WHERE "category" = 'inventory' AND "key" = 'document' AND json_valid("value")), 0) + queued_part."quantity")
    ))
  )
) OR EXISTS (SELECT 1 FROM sales_channels AS partial_channel, inventory_locations AS partial_location WHERE NOT EXISTS (SELECT 1 FROM sales_channel_locations AS partial_link WHERE partial_link.channel_id = partial_channel.id AND partial_link.location_id = partial_location.id)))), false) THEN
    RETURN NEW;
  END IF;
  INSERT INTO "system_kv" ("key", "value") VALUES ('catalog:kit-items:' || NEW."id", '1|')
  ON CONFLICT ("key") DO UPDATE SET "value" = (CAST(substr("system_kv"."value", 1, instr("system_kv"."value", '|') - 1) AS INTEGER) + 1) || '|';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
DROP TRIGGER "product_variants_kit_items_queue" ON "product_variants";
--> statement-breakpoint
CREATE TRIGGER "product_variants_kit_items_queue"
AFTER UPDATE OF "stock", "reserved_stock", "track_inventory", "fulfillment_kind", "deleted_at", "stock_version" ON "product_variants"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."product_variants_kit_items_queue_fn"();
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (285, '0285_kit_items_queue_by_band', 'be469e152a3c7922ffb1657ee4f8f90425fc47de003bb838a241717d5a5c4abc');
