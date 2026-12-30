-- See ../0309_delivery_days.sql.
ALTER TABLE "shipping_methods" ADD COLUMN "delivery_days_from" bigint;
--> statement-breakpoint
ALTER TABLE "shipping_methods" ADD COLUMN "delivery_days_to" bigint;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "cdep_shipping_methods_upd" ON "shipping_methods";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."cdep_shipping_methods_upd_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  PERFORM scalius_compat."cache_dep_bump"(ARRAY(SELECT key_list.value AS dep FROM unnest(ARRAY['ship', 't:shipping_methods']::text[]) AS key_list(value)));
  RETURN NULL;
END
$trigger_function$;
CREATE CONSTRAINT TRIGGER "cdep_shipping_methods_upd"
AFTER UPDATE ON "shipping_methods"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
WHEN ((OLD."id" IS DISTINCT FROM NEW."id" OR OLD."name" IS DISTINCT FROM NEW."name" OR OLD."fee_minor" IS DISTINCT FROM NEW."fee_minor" OR OLD."rate_source" IS DISTINCT FROM NEW."rate_source" OR OLD."rate_service" IS DISTINCT FROM NEW."rate_service" OR OLD."fallback_fee_minor" IS DISTINCT FROM NEW."fallback_fee_minor" OR OLD."description" IS DISTINCT FROM NEW."description" OR OLD."is_active" IS DISTINCT FROM NEW."is_active" OR OLD."sort_order" IS DISTINCT FROM NEW."sort_order" OR OLD."created_at" IS DISTINCT FROM NEW."created_at" OR OLD."deleted_at" IS DISTINCT FROM NEW."deleted_at" OR OLD."zone_id" IS DISTINCT FROM NEW."zone_id" OR OLD."free_over_minor" IS DISTINCT FROM NEW."free_over_minor" OR OLD."pickup_address" IS DISTINCT FROM NEW."pickup_address" OR OLD."pickup_hours" IS DISTINCT FROM NEW."pickup_hours" OR OLD."delivery_days_from" IS DISTINCT FROM NEW."delivery_days_from" OR OLD."delivery_days_to" IS DISTINCT FROM NEW."delivery_days_to" OR OLD."kind" IS DISTINCT FROM NEW."kind"))
EXECUTE FUNCTION scalius_compat."cdep_shipping_methods_upd_fn"();
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (309, '0309_delivery_days', '75f851712db6b624c7887febcb8fdd09b684b3bb80be633c4413a4892d99cba4');
