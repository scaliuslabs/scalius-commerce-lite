-- An app that listens to every order event heard of hand-overs too, until 0264 ended `order.fulfilled`; that
-- migration told only the apps that name the event. Said once, in the app's log.
-- rewrites plugin_log_entries: one new row per installed app that lists `order.*` and no hand-over event
INSERT INTO plugin_log_entries (id, plugin_id, level, source, message)
SELECT 'plg_' || (CAST(strftime('%s', 'now') AS INTEGER) * 1000) || lower(hex(randomblob(6))), plugin_id, 'warn', 'host', 'The event `order.fulfilled` is gone, so `order.*` brings no hand-over any more: listen to `fulfillment.created` too.'
FROM plugin_installations WHERE manifest_json LIKE '%"order.*"%' AND manifest_json NOT LIKE '%"order.fulfilled"%'
	AND manifest_json NOT LIKE '%"fulfillment.*"%' AND manifest_json NOT LIKE '%"fulfillment.created"%';
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (266, '0266_say_order_star_lost_handover', 'b2fa11ed1c173de4283f71949f3db4c8f1162b5fbadbe2a3c8766d32fb31218f');
