-- See ../0263_one_handover_event.sql.
DROP TRIGGER IF EXISTS "evt_order_fulfillments_created" ON "order_fulfillments";
--> statement-breakpoint
DROP FUNCTION IF EXISTS scalius_compat."evt_order_fulfillments_created_fn"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "evt_order_fulfillment_lines_facts" ON "order_fulfillment_lines";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."evt_order_fulfillment_lines_facts_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'fulfillment.*', 'fulfillment.created')) THEN
    RETURN NULL;
  END IF;
  UPDATE "event_outbox" SET "data" = jsonb_set("data"::jsonb, '{lines}', coalesce((SELECT jsonb_agg("line"."fact" ORDER BY "line"."line_order") FROM (SELECT jsonb_build_object('orderItemId', "ledger"."order_item_id", 'variantId', "item"."variant_id", 'quantity', "ledger"."quantity") AS "fact", "ledger"."order_item_id" AS "line_order" FROM "order_fulfillment_lines" AS "ledger" LEFT JOIN "order_items" AS "item" ON "item"."id" = "ledger"."order_item_id" WHERE "ledger"."fulfillment_id" = NEW."fulfillment_id" ORDER BY "ledger"."order_item_id" LIMIT 500) AS "line"), '[]'::jsonb))::text WHERE "resource_type" IN ('fulfillment') AND "resource_id" IN (NEW."fulfillment_id") AND "topic" IN ('fulfillment.created') AND "status" = 'pending' AND ("data"::jsonb ->> 'fulfillmentId') = NEW."fulfillment_id";
  RETURN NULL;
END
$trigger_function$;
CREATE TRIGGER "evt_order_fulfillment_lines_facts"
AFTER INSERT ON "order_fulfillment_lines"
FOR EACH ROW
EXECUTE FUNCTION scalius_compat."evt_order_fulfillment_lines_facts_fn"();
--> statement-breakpoint
INSERT INTO plugin_log_entries (id, plugin_id, level, source, message)
SELECT 'plg_' || (floor(extract(epoch FROM now()))::bigint * 1000)::text || substr(md5(random()::text || plugin_id), 1, 12), plugin_id, 'warn', 'host', 'The event `order.fulfilled` is gone: listen to `fulfillment.created` instead.'
FROM plugin_installations WHERE manifest_json LIKE '%"order.fulfilled"%';
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (263, '0263_one_handover_event', 'fe3b853f08611652f94c98e5b2a98bbc7cc773efa88ad1ad8e41f10865ea197b');
