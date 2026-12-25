-- One event per hand-over: `order.fulfilled` was written on the same insert as
-- `fulfillment.created`, with the same lines, and its name promised a whole order.
-- The amendment that fills in the lines is re-created for the one topic left.
-- An app that lists the old one keeps running and reads in its log what to listen to.
-- rewrites plugin_log_entries: one new row per installed app that lists it
DROP TRIGGER `evt_order_fulfillments_created`;
--> statement-breakpoint
DROP TRIGGER `evt_order_fulfillment_lines_facts`;
--> statement-breakpoint
CREATE TRIGGER `evt_order_fulfillment_lines_facts` AFTER INSERT ON `order_fulfillment_lines`
WHEN EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'fulfillment.*', 'fulfillment.created'))
BEGIN
  UPDATE `event_outbox` SET `data` = json_set(`data`, '$.lines', json((SELECT json_group_array(json(`line`.`fact`)) FROM (SELECT json_object('orderItemId', `ledger`.`order_item_id`, 'variantId', `item`.`variant_id`, 'quantity', `ledger`.`quantity`) AS `fact`, `ledger`.`order_item_id` AS `line_order` FROM `order_fulfillment_lines` AS `ledger` LEFT JOIN `order_items` AS `item` ON `item`.`id` = `ledger`.`order_item_id` WHERE `ledger`.`fulfillment_id` = NEW.`fulfillment_id` ORDER BY `ledger`.`order_item_id` LIMIT 500) AS `line`))) WHERE `resource_type` IN ('fulfillment') AND `resource_id` IN (NEW.`fulfillment_id`) AND `topic` IN ('fulfillment.created') AND `status` = 'pending' AND json_extract(`data`, '$.fulfillmentId') = NEW.`fulfillment_id`;
END;
--> statement-breakpoint
INSERT INTO plugin_log_entries (id, plugin_id, level, source, message)
SELECT 'plg_' || (CAST(strftime('%s', 'now') AS INTEGER) * 1000) || lower(hex(randomblob(6))), plugin_id, 'warn', 'host', 'The event `order.fulfilled` is gone: listen to `fulfillment.created` instead.'
FROM plugin_installations WHERE manifest_json LIKE '%"order.fulfilled"%';
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (264, '0264_one_handover_event', 'fe3b853f08611652f94c98e5b2a98bbc7cc773efa88ad1ad8e41f10865ea197b');
