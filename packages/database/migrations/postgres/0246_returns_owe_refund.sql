-- See ../0246_returns_owe_refund.sql.
ALTER TABLE "order_refunds" ADD COLUMN "goodwill" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "order_returns" ADD COLUMN "owes_refund" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE INDEX "order_returns_owes_refund_idx" ON "order_returns" ("order_id") WHERE "order_returns"."owes_refund" = 1;
--> statement-breakpoint
-- rewrites order_returns: at most one row per return with goods received on an order whose refunds do not cover them
UPDATE "order_returns" SET "owes_refund" = 1
WHERE "status" IN ('receiving', 'completed') AND "order_id" IN (
  SELECT "o"."id" FROM "orders" AS "o"
  WHERE "o"."paid_amount_minor" > "o"."disputed_minor"
    AND "o"."id" IN (SELECT "order_id" FROM "order_return_lines" WHERE "received_quantity" > 0)
    AND ((
      SELECT coalesce(sum(("oi"."line_subtotal_minor" - "oi"."discount_amount_minor" + CASE WHEN "o"."prices_include_tax" = 1 THEN 0 ELSE "oi"."tax_amount_minor" END) * coalesce((
        SELECT CAST(sum("rl"."received_quantity") AS bigint) FROM "order_return_lines" AS "rl" WHERE "rl"."order_item_id" = "oi"."id"
      ), 0) / "oi"."quantity"), 0) FROM "order_items" AS "oi" WHERE "oi"."order_id" = "o"."id" AND "oi"."quantity" > 0
    ) > (
      SELECT coalesce(sum("p"."amount_minor"), 0) FROM "order_payments" AS "p"
      WHERE "p"."order_id" = "o"."id" AND "p"."payment_type" = 'refund' AND "p"."status" = 'refunded'
    ) OR EXISTS (
      SELECT "named"."order_item_id" FROM "order_refund_lines" AS "named" WHERE "named"."order_id" = "o"."id"
      GROUP BY "named"."order_item_id"
      HAVING sum("named"."quantity") > coalesce((SELECT sum("back"."received_quantity") FROM "order_return_lines" AS "back" WHERE "back"."order_item_id" = "named"."order_item_id"), 0)
    ))
);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."order_returns_owe_again_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((NEW."paid_amount_minor" - NEW."disputed_minor" > OLD."paid_amount_minor" - OLD."disputed_minor"), false) THEN
    RETURN NEW;
  END IF;
  UPDATE "order_returns" SET "owes_refund" = 1 WHERE "order_id" = NEW."id" AND "owes_refund" = 0 AND "status" IN ('receiving', 'completed');
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "order_returns_owe_again"
AFTER UPDATE OF "paid_amount_minor", "disputed_minor" ON "orders"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."order_returns_owe_again_fn"();
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (246, '0246_returns_owe_refund', '6ba45ad09076bf149b22b2857e98cc4801b0510228ebdad8e4f9042a9fa80204');
