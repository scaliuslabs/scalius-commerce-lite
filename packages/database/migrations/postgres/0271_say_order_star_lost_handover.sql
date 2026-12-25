-- See ../0271_say_order_star_lost_handover.sql.
INSERT INTO plugin_log_entries (id, plugin_id, level, source, message)
SELECT 'plg_' || (floor(extract(epoch FROM now()))::bigint * 1000)::text || substr(md5(random()::text || plugin_id), 1, 12), plugin_id, 'warn', 'host', 'The event `order.fulfilled` is gone, so `order.*` brings no hand-over any more: listen to `fulfillment.created` too.'
FROM plugin_installations WHERE manifest_json LIKE '%"order.*"%' AND manifest_json NOT LIKE '%"order.fulfilled"%'
	AND manifest_json NOT LIKE '%"fulfillment.*"%' AND manifest_json NOT LIKE '%"fulfillment.created"%';
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (271, '0271_say_order_star_lost_handover', 'b2fa11ed1c173de4283f71949f3db4c8f1162b5fbadbe2a3c8766d32fb31218f');
