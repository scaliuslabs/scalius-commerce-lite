-- A cancelled order is never announced paid: money that comes for it too late goes back by itself,
-- and an app that delivers on order.paid would have delivered it.
DROP TRIGGER "evt_orders_paid" ON "orders";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."evt_orders_paid_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'order.*', 'order.paid')) THEN
    RETURN NULL;
  END IF;
  INSERT INTO "event_outbox" ("id", "topic", "resource_type", "resource_id", "data") VALUES ('evt_' || floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text || substr(md5(random()::text || clock_timestamp()::text), 1, 12), 'order.paid', 'order', NEW."id", jsonb_build_object('orderId', NEW."id", 'previousPaymentStatus', OLD."payment_status", 'paymentStatus', NEW."payment_status")::text);
  RETURN NULL;
END
$trigger_function$;
CREATE TRIGGER "evt_orders_paid"
AFTER UPDATE ON "orders"
FOR EACH ROW
WHEN ((NEW."payment_status" = 'paid' AND OLD."payment_status" IS DISTINCT FROM 'paid' AND NEW."status" NOT IN ('incomplete', 'cancelled')))
EXECUTE FUNCTION scalius_compat."evt_orders_paid_fn"();
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (251, '0251_order_paid_never_cancelled', '3181efe5c9134bc1d74cc9fa9f698c546fdf03183d8f6014d7af2cba192a9f02');
