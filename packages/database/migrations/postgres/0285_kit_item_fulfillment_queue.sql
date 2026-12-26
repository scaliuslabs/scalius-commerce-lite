-- See ../0285_kit_item_fulfillment_queue.sql.
-- The queue functions 0224 and 0229 wrote here read the version with instr(), a bigint substr() does not take, so a
-- store upgraded by those files refused every write of a kit's item. All six now read it with position().
-- rewrites system_kv: one row per SKU that is an item of a kit, none in a store without kits
DROP TRIGGER "product_variants_kit_items_queue" ON "product_variants";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."product_variants_kit_items_queue_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce(((OLD."stock" IS DISTINCT FROM NEW."stock" OR OLD."reserved_stock" IS DISTINCT FROM NEW."reserved_stock" OR OLD."track_inventory" IS DISTINCT FROM NEW."track_inventory"
    OR OLD."deleted_at" IS DISTINCT FROM NEW."deleted_at" OR OLD."stock_version" IS DISTINCT FROM NEW."stock_version"
    OR OLD."fulfillment_kind" IS DISTINCT FROM NEW."fulfillment_kind" OR OLD."product_id" IS DISTINCT FROM NEW."product_id")
  AND EXISTS (SELECT 1 FROM "variant_components" AS queued_part WHERE queued_part."component_variant_id" = NEW."id")), false) THEN
    RETURN NEW;
  END IF;
  INSERT INTO "system_kv" ("key", "value") VALUES ('catalog:kit-items:' || NEW."id", '1|')
  ON CONFLICT ("key") DO UPDATE SET "value" = (CAST(substr("system_kv"."value", 1, position('|' in "system_kv"."value") - 1) AS INTEGER) + 1) || '|';
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "product_variants_kit_items_queue"
AFTER UPDATE OF "stock", "reserved_stock", "track_inventory", "deleted_at", "stock_version", "fulfillment_kind", "product_id" ON "product_variants"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."product_variants_kit_items_queue_fn"();
--> statement-breakpoint
DO $block$
DECLARE queue_function regprocedure;
BEGIN
  FOR queue_function IN SELECT oid FROM pg_proc
    WHERE pronamespace = 'scalius_compat'::regnamespace AND proname LIKE '%\_kit\_items\_queue%'
  LOOP
    EXECUTE replace(pg_get_functiondef(queue_function), $old$instr("system_kv"."value", '|')$old$, $new$position('|' in "system_kv"."value")$new$);
  END LOOP;
END
$block$;
--> statement-breakpoint
INSERT INTO "system_kv" ("key", "value")
SELECT DISTINCT 'catalog:kit-items:' || "component_variant_id", '1|' FROM "variant_components"
ON CONFLICT ("key") DO UPDATE SET "value" = (CAST(substr("system_kv"."value", 1, position('|' in "system_kv"."value") - 1) AS INTEGER) + 1) || '|';
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (285, '0285_kit_item_fulfillment_queue', '4453536e380d60b3b490cbcd53819b4adcd0387bd6139e035675f2860a00fd8e');
