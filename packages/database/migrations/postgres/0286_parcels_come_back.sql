-- See ../0286_parcels_come_back.sql.
ALTER TABLE "delivery_shipments" ADD COLUMN "picked_up_at" bigint;
--> statement-breakpoint
ALTER TABLE "delivery_shipments" ADD COLUMN "returning_at" bigint;
--> statement-breakpoint
CREATE INDEX "delivery_shipments_returning_idx" ON "delivery_shipments" ("returning_at") WHERE "returning_at" IS NOT NULL;
--> statement-breakpoint
DROP INDEX "order_fulfillments_shipment_unique";
--> statement-breakpoint
CREATE UNIQUE INDEX "order_fulfillments_shipment_active_unique" ON "order_fulfillments" ("shipment_id") WHERE "shipment_id" IS NOT NULL AND "status" = 'active';
--> statement-breakpoint
CREATE INDEX "order_fulfillments_shipment_idx" ON "order_fulfillments" ("shipment_id") WHERE "shipment_id" IS NOT NULL;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."order_fulfillment_lines_bounds_insert_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((NOT EXISTS (
  SELECT 1 FROM "order_items" AS oi
  WHERE oi."id" = NEW."order_item_id"
    AND oi."fulfilled_quantity" + NEW."quantity" <= oi."quantity"
    AND (EXISTS (
      SELECT 1 FROM "order_fulfillments" AS handed INNER JOIN "order_fulfillments" AS earlier ON earlier."shipment_id" = handed."shipment_id" AND earlier."status" = 'voided'
      INNER JOIN "order_fulfillment_lines" AS carried ON carried."fulfillment_id" = earlier."id" AND carried."order_item_id" = NEW."order_item_id" AND carried."quantity" >= NEW."quantity"
      WHERE handed."id" = NEW."fulfillment_id"
    ) OR oi."fulfilled_quantity" + NEW."quantity" + (
      SELECT coalesce(sum(w."quantity"), 0) FROM "order_withheld_units" AS w WHERE w."order_item_id" = NEW."order_item_id"
    ) + (
      SELECT coalesce(sum(CASE WHEN r."price_reduction" = 1 AND (SELECT sold."payment_status" FROM "orders" AS sold WHERE sold."id" = oi."order_id") <> 'refunded' THEN l."back_quantity" ELSE l."quantity" END), 0) FROM "order_refund_lines" AS l INNER JOIN "order_refunds" AS r ON r."id" = l."refund_id"
      WHERE l."order_item_id" = NEW."order_item_id" AND r."status" <> 'failed'
    ) - least((
      SELECT coalesce(sum(l."back_quantity"), 0) FROM "order_refund_lines" AS l INNER JOIN "order_refunds" AS r ON r."id" = l."refund_id"
      WHERE l."order_item_id" = NEW."order_item_id" AND r."status" <> 'failed'
    ), (
      SELECT coalesce(sum(b."received_quantity"), 0) FROM "order_return_lines" AS b INNER JOIN "order_returns" AS ret ON ret."id" = b."return_id"
      WHERE b."order_item_id" = NEW."order_item_id" AND ret."status" NOT IN ('cancelled', 'rejected')
    )) <= oi."quantity")
)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'fulfilment exceeds the unfulfilled line quantity';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."delivery_shipments_cost_moves_order_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce(((NEW."status" <> 'cancelled' AND NOT (NEW."status" = 'failed' AND NEW."external_id" IS NULL)) <> (OLD."status" <> 'cancelled' AND NOT (OLD."status" = 'failed' AND OLD."external_id" IS NULL))
    OR (NEW."courier_charge_minor" IS DISTINCT FROM OLD."courier_charge_minor" AND (NEW."status" <> 'cancelled' AND NOT (NEW."status" = 'failed' AND NEW."external_id" IS NULL)))), false) THEN
    RETURN NEW;
  END IF;
  UPDATE "orders" SET "updated_at" = unixepoch() WHERE "id" = NEW."order_id" AND "updated_at" < unixepoch();
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "delivery_shipments_cost_moves_order"
AFTER UPDATE OF "status", "external_id", "courier_charge_minor" ON "delivery_shipments"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."delivery_shipments_cost_moves_order_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."delivery_shipments_gone_moves_order_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((OLD."status" <> 'cancelled' AND NOT (OLD."status" = 'failed' AND OLD."external_id" IS NULL)), false) THEN
    RETURN OLD;
  END IF;
  UPDATE "orders" SET "updated_at" = unixepoch() WHERE "id" = OLD."order_id" AND "updated_at" < unixepoch();
  RETURN OLD;
END
$trigger_function$;
CREATE TRIGGER "delivery_shipments_gone_moves_order"
AFTER DELETE ON "delivery_shipments"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."delivery_shipments_gone_moves_order_fn"();
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (286, '0286_parcels_come_back', 'b3084104cfc4691c43fe65fd643ff3f6e466bccb198ba6615d8c071e1f530235');
