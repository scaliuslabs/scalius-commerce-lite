-- See ../0240_line_change_event.sql.
CREATE OR REPLACE FUNCTION scalius_compat."evt_order_amendments_created_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'order.*', 'order.updated')) THEN
    RETURN NULL;
  END IF;
  INSERT INTO "event_outbox" ("id", "topic", "resource_type", "resource_id", "data") VALUES ('evt_' || floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text || substr(md5(random()::text || clock_timestamp()::text), 1, 12), 'order.updated', 'order', NEW."order_id", jsonb_build_object('orderId', NEW."order_id", 'previousStatus', (SELECT "status" FROM "orders" WHERE "id" = NEW."order_id"), 'status', (SELECT "status" FROM "orders" WHERE "id" = NEW."order_id"), 'previousPaymentStatus', (SELECT "payment_status" FROM "orders" WHERE "id" = NEW."order_id"), 'paymentStatus', (SELECT "payment_status" FROM "orders" WHERE "id" = NEW."order_id"), 'previousFulfillmentStatus', (SELECT "fulfillment_status" FROM "orders" WHERE "id" = NEW."order_id"), 'fulfillmentStatus', (SELECT "fulfillment_status" FROM "orders" WHERE "id" = NEW."order_id"))::text);
  RETURN NULL;
END
$trigger_function$;
CREATE TRIGGER "evt_order_amendments_created"
AFTER INSERT ON "order_amendments"
FOR EACH ROW
WHEN ((NEW."before_snapshot"::jsonb #>> '{order,totalAmountMinor}') = (NEW."after_snapshot"::jsonb #>> '{order,totalAmountMinor}'))
EXECUTE FUNCTION scalius_compat."evt_order_amendments_created_fn"();
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (240, '0240_line_change_event', '043940c4d0e51e770e52eee3b633c8d52a86ce91bdd08b41709eb05860c1dced');
