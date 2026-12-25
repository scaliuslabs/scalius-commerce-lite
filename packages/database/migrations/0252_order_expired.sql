-- order.expired: an online checkout ended before its order was placed (never paid, or cancelled by
-- staff while it waited). No order.created came before it, and no order.cancelled comes with it.
CREATE TRIGGER `evt_orders_expired` AFTER UPDATE ON `orders`
WHEN (OLD.`status` = 'incomplete' AND NEW.`status` = 'cancelled') AND EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'order.*', 'order.expired'))
BEGIN
  INSERT INTO `event_outbox` (`id`, `topic`, `resource_type`, `resource_id`, `data`) VALUES ('evt_' || CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) || lower(hex(randomblob(6))), 'order.expired', 'order', NEW.`id`, json_object('orderId', NEW.`id`));
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (252, '0252_order_expired', 'ee3bac4e614cfac8b6b633e2b50253010f07307bb0ebba981505fe59067a2c17');
