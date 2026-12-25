-- See ../0261_refunded_units_stay.sql.
CREATE OR REPLACE FUNCTION scalius_compat."order_fulfillment_lines_bounds_insert_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((NOT EXISTS (
  SELECT 1 FROM "order_items" AS oi
  WHERE oi."id" = NEW."order_item_id"
    AND oi."fulfilled_quantity" + NEW."quantity" + (
      SELECT coalesce(sum(w."quantity"), 0) FROM "order_withheld_units" AS w WHERE w."order_item_id" = NEW."order_item_id"
    ) + (
      SELECT (CASE WHEN kept."units" > 0 THEN kept."units" ELSE 0 END) FROM (SELECT (
        SELECT coalesce(sum(rl."quantity"), 0) FROM "order_refund_lines" AS rl
        INNER JOIN "order_refunds" AS r ON r."id" = rl."refund_id"
        WHERE rl."order_item_id" = NEW."order_item_id" AND r."status" <> 'failed'
      ) - (
        SELECT coalesce(sum(back."received_quantity"), 0) FROM "order_return_lines" AS back
        INNER JOIN "order_returns" AS ret ON ret."id" = back."return_id"
        WHERE back."order_item_id" = NEW."order_item_id" AND ret."status" NOT IN ('cancelled', 'rejected')
      ) AS "units") AS kept
    ) <= oi."quantity"
)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'fulfilment exceeds the unfulfilled line quantity';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (261, '0261_refunded_units_stay', '4d7b067095608680956ce6555a1bf02a8900d954b8473afc869266a21f097b83');
