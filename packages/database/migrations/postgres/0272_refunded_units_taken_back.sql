-- See ../0272_refunded_units_taken_back.sql.
CREATE OR REPLACE FUNCTION scalius_compat."order_refund_lines_update_blocked_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NEW."id" <> OLD."id" OR NEW."refund_id" <> OLD."refund_id" OR NEW."order_id" <> OLD."order_id"
    OR NEW."order_item_id" <> OLD."order_item_id" OR NEW."quantity" <> OLD."quantity" OR NEW."created_at" <> OLD."created_at"
    OR NEW."unsent_quantity" < OLD."unsent_quantity" OR NEW."unsent_quantity" > NEW."quantity" THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'refund lines are immutable';
  END IF;
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (272, '0272_refunded_units_taken_back', 'a26564d8e87a3d369734e5d2ec6c67d81675da194a535f42a9969c4775387421');
