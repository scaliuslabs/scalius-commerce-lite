-- See ../0260_refunds_owe_rest.sql.
ALTER TABLE "order_refunds" ADD COLUMN "owes_rest" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
-- rewrites order_refunds: no entry, no refund has the mark yet
CREATE INDEX "order_refunds_owes_rest_idx" ON "order_refunds" ("order_id") WHERE "order_refunds"."owes_rest" = 1;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."order_refunds_owe_again_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((NEW."paid_amount_minor" - NEW."disputed_minor" > OLD."paid_amount_minor" - OLD."disputed_minor"), false) THEN
    RETURN NEW;
  END IF;
  UPDATE "order_refunds" SET "owes_rest" = 1 WHERE "order_id" = NEW."id" AND "owes_rest" = 0;
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "order_refunds_owe_again"
AFTER UPDATE OF "paid_amount_minor", "disputed_minor" ON "orders"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."order_refunds_owe_again_fn"();
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (260, '0260_refunds_owe_rest', 'd0077cdc5354e285c00c24ed6272f8eeb56138d906b8d4fabc452bd5b1d06f25');
