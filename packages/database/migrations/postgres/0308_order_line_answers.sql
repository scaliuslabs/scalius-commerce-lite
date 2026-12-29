-- See ../0308_order_line_answers.sql.
ALTER TABLE "order_items" ADD COLUMN "answers" text COLLATE "C";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."evt_order_items_answered_fn"()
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
CREATE TRIGGER "evt_order_items_answered"
AFTER UPDATE ON "order_items"
FOR EACH ROW
WHEN ((OLD."answers" IS DISTINCT FROM NEW."answers"))
EXECUTE FUNCTION scalius_compat."evt_order_items_answered_fn"();
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (308, '0308_order_line_answers', '19a6c7bf6b704e07ab021d8f3600a8288b7f53923322dba8f48809494cebde5e');