-- order.expired: an online checkout ended before its order was placed (never paid, or cancelled by
-- staff while it waited). No order.created came before it, and no order.cancelled comes with it.
CREATE OR REPLACE FUNCTION scalius_compat."evt_orders_expired_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'order.*', 'order.expired')) THEN
    RETURN NULL;
  END IF;
  INSERT INTO "event_outbox" ("id", "topic", "resource_type", "resource_id", "data") VALUES ('evt_' || floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text || substr(md5(random()::text || clock_timestamp()::text), 1, 12), 'order.expired', 'order', NEW."id", jsonb_build_object('orderId', NEW."id")::text);
  RETURN NULL;
END
$trigger_function$;
CREATE TRIGGER "evt_orders_expired"
AFTER UPDATE ON "orders"
FOR EACH ROW
WHEN ((OLD."status" = 'incomplete' AND NEW."status" = 'cancelled'))
EXECUTE FUNCTION scalius_compat."evt_orders_expired_fn"();
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (254, '0254_order_expired', 'ee3bac4e614cfac8b6b633e2b50253010f07307bb0ebba981505fe59067a2c17');
