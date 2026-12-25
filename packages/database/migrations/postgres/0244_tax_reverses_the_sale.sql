-- See ../0244_tax_reverses_the_sale.sql. Both triggers of 0188 run this function.
CREATE OR REPLACE FUNCTION scalius_compat."tax_document_refund_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  INSERT INTO "tax_document_commands" ("id", "operation", "order_id", "provider_id", "calculation_id", "refund_id", "amount_minor", "tax_minor")
  SELECT 'tax-refund:' || NEW."order_id" || ':' || NEW."id", 'refund', NEW."order_id", "snapshot"."provider_id", "snapshot"."provider_calculation_id", NEW."id",
    least(NEW."amount_minor", "sale"."total" - least("sale"."total", "sale"."received" - "sale"."returned") - "sale"."reversed"), 0
  FROM "order_tax_snapshots" AS "snapshot"
  CROSS JOIN (SELECT "total_amount_minor" AS "total",
      (SELECT coalesce(sum("paid"."amount_minor"), 0) FROM "order_payments" AS "paid"
        WHERE "paid"."order_id" = NEW."order_id" AND "paid"."payment_type" <> 'refund' AND "paid"."status" = 'succeeded'
          AND coalesce(("paid"."metadata"::jsonb #>> '{latePayment,counts}'), '') <> 'no') AS "received",
      (SELECT coalesce(sum("back"."amount_minor"), 0) FROM "order_payments" AS "back"
        LEFT JOIN "order_payments" AS "source" ON "source"."id" = ("back"."metadata"::jsonb ->> 'sourcePaymentId')
        WHERE "back"."order_id" = NEW."order_id" AND "back"."payment_type" = 'refund' AND "back"."status" = 'refunded'
          AND coalesce(("source"."metadata"::jsonb #>> '{latePayment,counts}'), '') <> 'no') AS "returned",
      (SELECT coalesce(sum("amount_minor"), 0) FROM "tax_document_commands"
        WHERE "order_id" = NEW."order_id" AND "operation" = 'refund') AS "reversed"
    FROM "orders" WHERE "id" = NEW."order_id") AS "sale"
  WHERE "snapshot"."order_id" = NEW."order_id" AND "snapshot"."provider_id" <> 'system' AND "snapshot"."provider_calculation_id" IS NOT NULL
    AND "sale"."total" - least("sale"."total", "sale"."received" - "sale"."returned") > "sale"."reversed"
    AND NOT EXISTS (SELECT 1 FROM "order_payments" AS "late"
      WHERE "late"."id" = (NEW."metadata"::jsonb ->> 'sourcePaymentId') AND ("late"."metadata"::jsonb #>> '{latePayment,counts}') = 'no')
  ON CONFLICT ("id") DO NOTHING;
  RETURN NULL;
END
$trigger_function$;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (244, '0244_tax_reverses_the_sale', '7ca12d446dbbb94ed10a60c71a11bdc4f3b85487bed4a458b61c7ff7b16c6b05');
