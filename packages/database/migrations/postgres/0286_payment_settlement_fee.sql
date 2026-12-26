-- See ../0286_payment_settlement_fee.sql.
ALTER TABLE "order_payments" ADD COLUMN "settlement_fee_minor" bigint;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "evt_payments_update" ON "order_payments";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."evt_payments_update_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'payment.*', 'payment.updated')) THEN
    RETURN NULL;
  END IF;
  INSERT INTO "event_outbox" ("id", "topic", "resource_type", "resource_id", "data") VALUES ('evt_' || floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text || substr(md5(random()::text || clock_timestamp()::text), 1, 12), 'payment.updated', 'payment', NEW."id", jsonb_build_object('paymentId', NEW."id", 'orderId', NEW."order_id", 'provider', NEW."payment_method", 'previousStatus', OLD."status", 'status', NEW."status")::text);
  RETURN NULL;
END
$trigger_function$;
CREATE TRIGGER "evt_payments_update"
AFTER UPDATE ON "order_payments"
FOR EACH ROW
WHEN ((OLD."status" IS DISTINCT FROM NEW."status" OR OLD."settlement_fee_minor" IS DISTINCT FROM NEW."settlement_fee_minor"))
EXECUTE FUNCTION scalius_compat."evt_payments_update_fn"();
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (286, '0286_payment_settlement_fee', '0c250b5c2da445960e3aae2f74d28e180a262db610620ae0c77c7d00c30af83e');
